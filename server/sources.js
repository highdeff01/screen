// Sources: what this machine can learn from, beyond the repository.
//
// Three separate things live here, and they share one rule: nothing outside
// the project is ever written. Reads outside the project only work through a
// reference path the person registered, and an entire drive has to be
// registered deliberately (confirm: true). Tokens stay in a local file and are
// never sent back to the page.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = path.resolve(process.env.SIGHTLINE_WORKBENCH_DATA || path.join(ROOT, 'data', 'workbench'));
const STATE_FILE = path.join(DATA, 'sources.json');
const DOC_READER = path.join(HERE, 'doc-read.py');
const IS_WINDOWS = process.platform === 'win32';
const MAX_DOC = 400 * 1024;
const MAX_HITS = 200;
const MAX_FILES = 4000;

/* ------------------------------------------------------------------ state */

const KINDS = {
  github: { label: 'GitHub', baseUrl: 'https://api.github.com', probe: '/rate_limit', tokenHeader: 'Authorization', tokenPrefix: 'Bearer ' },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', probe: '/models', tokenHeader: 'Authorization', tokenPrefix: 'Bearer ' },
  opencode: { label: 'OpenCode', baseUrl: 'http://127.0.0.1:4096', probe: '/app', tokenHeader: '', tokenPrefix: '' },
};

const TEXT_EXT = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.md', '.txt', '.py', '.ps1', '.cmd', '.bat',
  '.css', '.html', '.htm', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.csv', '.log', '.sh', '.xml', '.sql', '.rs', '.go', '.java', '.c', '.h', '.cpp', '.hpp',
]);
const DOC_EXT = new Set([...TEXT_EXT, '.docx']);

// Folders a search never walks into: either noise or somewhere a person should
// open themselves.
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', '.cache',
  'AppData', 'Windows', 'Program Files', 'Program Files (x86)', 'ProgramData', '$Recycle.Bin',
  'System Volume Information', '.freebuff', 'data',
]);

const state = { sources: [], roots: [] };
let loaded = false;
let machineCache = null;
let machineAt = 0;

function ensure() {
  fs.mkdirSync(DATA, { recursive: true });
  if (loaded) return;
  loaded = true;
  try {
    if (fs.existsSync(STATE_FILE)) {
      const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (Array.isArray(saved.sources)) state.sources.push(...saved.sources.slice(0, 50));
      if (Array.isArray(saved.roots)) state.roots.push(...saved.roots.slice(0, 50));
    }
  } catch {
    /* a broken sources file is not worth failing a boot over */
  }
}

function save() {
  ensure();
  const snapshot = { version: 1, sources: state.sources, roots: state.roots };
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, STATE_FILE);
  try {
    fs.chmodSync(STATE_FILE, 0o600);
  } catch {
    /* best effort on filesystems without modes */
  }
}

const now = () => Date.now();
const uid = (prefix) => `${prefix}_${crypto.randomBytes(5).toString('hex')}`;

function text(value, limit = 200) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function hintFor(token) {
  const value = String(token || '');
  if (!value) return '';
  if (value.length <= 4) return '••••';
  return `••••${value.slice(-4)}`;
}

/* ------------------------------------------------------------- connections */

function normaliseKind(kind) {
  const key = String(kind || 'github').toLowerCase();
  return KINDS[key] ? key : 'github';
}

// A base URL is joined with a relative path and nothing else: no credentials
// in the URL, no protocol other than http(s), and no way to jump hosts.
function parseBase(input, kind) {
  const preset = KINDS[normaliseKind(kind)];
  const raw = String(input || preset.baseUrl || '').trim();
  if (!raw) return { error: 'A base URL is required.' };
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { error: 'That base URL is not a valid http(s) address.' };
  }
  if (!['http:', 'https:'].includes(url.protocol)) return { error: 'Only http and https connections are allowed.' };
  if (url.username || url.password) return { error: 'Put the token in the token field, not in the URL.' };
  url.search = '';
  url.hash = '';
  return { url: url.toString().replace(/\/$/, '') };
}

function joinUrl(base, sub, query) {
  const url = new URL(base);
  const rel = String(sub || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel && !url.pathname) return { error: 'A path is required.' };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rel)) return { error: 'A path, not a full URL: the connection already names the host.' };
  const parts = rel.split('/').filter(Boolean);
  if (parts.some((part) => part === '..' || part === '.')) return { error: 'A path cannot climb out of the connection.' };
  const prefix = url.pathname.replace(/\/$/, '');
  url.pathname = `${prefix}/${parts.map(encodeURIComponent).join('/')}`.replace(/\/{2,}/g, '/');
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return { url };
}

export function publicSource(source) {
  return {
    id: source.id,
    name: source.name,
    kind: source.kind,
    kindLabel: KINDS[source.kind]?.label || source.kind,
    baseUrl: source.baseUrl,
    probe: source.probe,
    tokenSet: Boolean(source.token),
    tokenHint: hintFor(source.token),
    createdAt: source.createdAt,
    lastCheck: source.lastCheck || null,
    lastStatus: source.lastStatus || null,
  };
}

export function listSources() {
  ensure();
  return state.sources.map(publicSource);
}

export function findSource(id) {
  ensure();
  return state.sources.find((source) => source.id === id) || null;
}

export function createSource(input = {}) {
  ensure();
  const kind = normaliseKind(input.kind);
  const name = text(input.name, 80) || KINDS[kind].label;
  if (state.sources.some((source) => source.name.toLowerCase() === name.toLowerCase())) {
    return { ok: false, error: `A connection named “${name}” already exists.` };
  }
  const base = parseBase(input.baseUrl, kind);
  if (base.error) return { ok: false, error: base.error };
  const token = kind === 'opencode' ? '' : String(input.token || '').trim();
  const source = {
    id: uid('src'),
    name,
    kind,
    baseUrl: base.url,
    probe: text(input.probe, 200) || KINDS[kind].probe,
    token,
    createdAt: now(),
  };
  state.sources.push(source);
  save();
  return { ok: true, source: publicSource(source), note: source.token ? 'The token is stored locally and shown only as its last four characters.' : '' };
}

export function updateSource(id, input = {}) {
  ensure();
  const source = findSource(id);
  if (!source) return { ok: false, error: 'No such connection.' };
  if (input.name) source.name = text(input.name, 80) || source.name;
  if (input.baseUrl) {
    const base = parseBase(input.baseUrl, source.kind);
    if (base.error) return { ok: false, error: base.error };
    source.baseUrl = base.url;
  }
  if (input.probe) source.probe = text(input.probe, 200);
  if (typeof input.token === 'string' && input.token.trim()) source.token = input.token.trim();
  if (input.clearToken) source.token = '';
  save();
  return { ok: true, source: publicSource(source) };
}

export function deleteSource(id) {
  ensure();
  const before = state.sources.length;
  state.sources = state.sources.filter((source) => source.id !== id);
  if (state.sources.length === before) return { ok: false, error: 'No such connection.' };
  save();
  return { ok: true, removed: id };
}

async function request(source, { path: sub, method = 'GET', body = null, query = null, timeoutMs = 15000 } = {}) {
  const target = joinUrl(source.baseUrl, sub || source.probe, query);
  if (target.error) return { ok: false, error: target.error, url: null };
  const headers = { accept: 'application/json' };
  const preset = KINDS[source.kind];
  if (source.token && preset.tokenHeader) headers[preset.tokenHeader] = `${preset.tokenPrefix}${source.token}`;
  if (source.kind === 'github') headers['user-agent'] = 'sightline-workbench';
  if (body !== null) headers['content-type'] = 'application/json';
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(target.url, {
      method,
      headers,
      body: body === null ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      signal: controller.signal,
      redirect: 'follow',
    });
    const raw = await response.text();
    let data = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = null;
    }
    return {
      ok: response.ok,
      status: response.status,
      ms: Date.now() - started,
      url: target.url,
      data,
      text: data === null ? raw.slice(0, 4000) : null,
      error: response.ok ? null : explainStatus(response.status, data, raw),
    };
  } catch (error) {
    const code = String(error?.cause?.code || error?.code || '');
    const origin = originOf(source);
    let message;
    if (error?.name === 'AbortError') message = `Nothing answered at ${origin} within ${Math.round(timeoutMs / 1000)}s.`;
    else if (code === 'ECONNREFUSED' || /ECONNREFUSED|fetch failed/i.test(error.message)) message = `Nothing answered at ${origin} — is that service running?`;
    else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') message = `The host in ${origin} could not be found.`;
    else if (/CERT|self-signed|DEPTH_ZERO/i.test(code) || /certificate/i.test(error.message)) message = `${origin} presented a certificate this machine does not trust.`;
    else message = error.message;
    return { ok: false, status: 0, ms: Date.now() - started, url: target.url, data: null, error: message };
  } finally {
    clearTimeout(timer);
  }
}

function originOf(source) {
  try {
    return new URL(source.baseUrl).origin;
  } catch {
    return source.baseUrl;
  }
}

function explainStatus(status, data, raw) {
  const message = data?.message || data?.error?.message || (raw || '').slice(0, 160);
  if (status === 401 || status === 403) return `${status}: the token was refused${message ? ` (${message})` : ''}.`;
  if (status === 404) return `404: not found${message ? ` (${message})` : ''}.`;
  if (status === 429) return `429: rate limited${message ? ` (${message})` : ''}.`;
  return `${status}${message ? `: ${message}` : ''}`;
}

function remember(source, result) {
  source.lastCheck = now();
  source.lastStatus = { ok: Boolean(result.ok), status: result.status || 0, ms: result.ms || 0, detail: result.detail || result.error || '' };
  save();
}

export async function testSource(id) {
  const source = findSource(id);
  if (!source) return { ok: false, error: 'No such connection.' };
  const result = await request(source, { path: source.probe });
  const detail = describeProbe(source, result);
  const out = { ok: result.ok, status: result.status, ms: result.ms, detail, error: result.error, url: result.url };
  // Record the answer first, so the connection handed back already carries it.
  remember(source, out);
  out.connection = publicSource(source);
  return out;
}

function describeProbe(source, result) {
  if (!result.ok) return result.error || 'No answer.';
  const data = result.data;
  if (source.kind === 'github' && data?.resources?.core) {
    return `${data.resources.core.remaining}/${data.resources.core.limit} requests left this hour.`;
  }
  if (source.kind === 'openai' && Array.isArray(data?.data)) return `${data.data.length} models available.`;
  if (source.kind === 'opencode' && data) return `OpenCode server answered${data.version ? ` (${data.version})` : ''}.`;
  if (Array.isArray(data)) return `${data.length} items.`;
  if (data && typeof data === 'object') return `${Object.keys(data).length} fields.`;
  return 'Answered.';
}

/* ---------------------------------------------------------- known services */

// GitHub's repo payload, cut down to what a project overview needs.
export function githubSummary(json = {}) {
  return {
    fullName: json.full_name || '',
    description: json.description || '',
    private: Boolean(json.private),
    stars: Number(json.stargazers_count || 0),
    forks: Number(json.forks_count || 0),
    openIssues: Number(json.open_issues_count || 0),
    language: json.language || '',
    defaultBranch: json.default_branch || '',
    updatedAt: json.updated_at || '',
    topics: Array.isArray(json.topics) ? json.topics.slice(0, 12) : [],
    url: json.html_url || '',
  };
}

export async function githubProject({ repo, sourceId = '', token = '' } = {}) {
  const name = text(repo, 160).replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/+$/, '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(name)) return { ok: false, error: 'Give a repository as owner/name.' };
  const source = sourceId
    ? findSource(sourceId)
    : { kind: 'github', baseUrl: KINDS.github.baseUrl, token: String(token || ''), probe: KINDS.github.probe };
  if (!source) return { ok: false, error: 'No such connection.' };

  const base = `/repos/${name}`;
  const errors = [];
  const repoInfo = await request(source, { path: base });
  if (!repoInfo.ok) return { ok: false, error: repoInfo.error, status: repoInfo.status, repo: name };

  const [commits, languages, issues, branches] = await Promise.all([
    request(source, { path: `${base}/commits`, query: { per_page: 5 } }),
    request(source, { path: `${base}/languages` }),
    request(source, { path: `${base}/issues`, query: { state: 'open', per_page: 8 } }),
    request(source, { path: `${base}/branches`, query: { per_page: 100 } }),
  ]);

  for (const [label, result] of [['commits', commits], ['languages', languages], ['issues', issues], ['branches', branches]]) {
    if (!result.ok) errors.push(`${label}: ${result.error || result.status}`);
  }

  return {
    ok: true,
    repo: githubSummary(repoInfo.data),
    commits: Array.isArray(commits.data)
      ? commits.data.slice(0, 5).map((entry) => ({
          sha: String(entry.sha || '').slice(0, 7),
          message: String(entry.commit?.message || '').split('\n')[0].slice(0, 120),
          author: entry.commit?.author?.name || entry.author?.login || '',
          date: entry.commit?.author?.date || '',
        }))
      : [],
    languages: languages.ok && languages.data && typeof languages.data === 'object' ? languages.data : {},
    issues: Array.isArray(issues.data)
      ? issues.data
          .filter((entry) => !entry.pull_request)
          .slice(0, 8)
          .map((entry) => ({ number: entry.number, title: String(entry.title || '').slice(0, 140), labels: (entry.labels || []).map((label) => label.name).slice(0, 5), updatedAt: entry.updated_at }))
      : [],
    branchCount: Array.isArray(branches.data) ? branches.data.length : null,
    errors,
  };
}

export async function openaiInfo({ sourceId = '', token = '' } = {}) {
  const source = sourceId
    ? findSource(sourceId)
    : { kind: 'openai', baseUrl: KINDS.openai.baseUrl, token: String(token || ''), probe: KINDS.openai.probe };
  if (!source) return { ok: false, error: 'No such connection.' };
  const result = await request(source, { path: '/models' });
  if (!result.ok) return { ok: false, error: result.error, status: result.status };
  const models = Array.isArray(result.data?.data) ? result.data.data.map((model) => model.id).filter(Boolean) : [];
  return {
    ok: true,
    count: models.length,
    chat: models.filter((id) => /^(gpt|o[1-9]|chatgpt)/i.test(id)).slice(0, 40),
    embedding: models.filter((id) => /embed/i.test(id)).slice(0, 12),
    image: models.filter((id) => /(dall-e|image)/i.test(id)).slice(0, 12),
    first: models.slice(0, 12),
  };
}

// One local project, read without a model: what it is, what it can run, and
// how it is laid out. Used by the project card and by `projectInfo`.
function localProject(rel = '') {
  const dir = path.resolve(ROOT, rel || '.');
  const relative = path.relative(ROOT, dir);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return { ok: false, error: 'That project is outside the workspace.' };
  if (!fs.existsSync(dir)) return { ok: false, error: 'That folder does not exist.' };
  const out = { ok: true, path: relative.split(path.sep).join('/') || '.', name: path.basename(dir), manifest: null, languages: {}, tests: 0, files: 0, notes: [] };
  const counts = {};
  let seen = 0;
  const walk = (current, depth) => {
    if (seen > 3000 || depth > 4) return;
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen > 3000) return;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path.join(current, entry.name), depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      seen += 1;
      out.files += 1;
      const ext = path.extname(entry.name).toLowerCase();
      counts[ext || '(none)'] = (counts[ext || '(none)'] || 0) + 1;
      if (/\.(test|spec)\.[a-z]+$/i.test(entry.name) || /^test_.*\.py$/i.test(entry.name)) out.tests += 1;
    }
  };
  walk(dir, 0);
  const rank = [
    ['.js', 'JavaScript'], ['.mjs', 'JavaScript'], ['.cjs', 'JavaScript'], ['.ts', 'TypeScript'], ['.tsx', 'TypeScript'],
    ['.py', 'Python'], ['.html', 'HTML'], ['.css', 'CSS'], ['.cpp', 'C++'], ['.cc', 'C++'], ['.c', 'C'], ['.rs', 'Rust'], ['.go', 'Go'], ['.java', 'Java'],
  ];
  for (const [ext, label] of rank) {
    if (counts[ext]) out.languages[label] = (out.languages[label] || 0) + counts[ext];
  }
  const manifest = path.join(dir, 'package.json');
  if (fs.existsSync(manifest)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      out.manifest = {
        file: 'package.json',
        name: pkg.name || '',
        version: pkg.version || '',
        scripts: Object.keys(pkg.scripts || {}),
        dependencies: Object.keys(pkg.dependencies || {}).slice(0, 40),
        devDependencies: Object.keys(pkg.devDependencies || {}).slice(0, 40),
        type: pkg.type || 'commonjs',
      };
      if (!pkg.scripts?.test) out.notes.push('package.json has no test script.');
    } catch {
      out.notes.push('package.json could not be parsed.');
    }
  }
  for (const name of ['pyproject.toml', 'requirements.txt', 'setup.py', 'Cargo.toml', 'go.mod', 'Makefile']) {
    if (fs.existsSync(path.join(dir, name))) out.notes.push(`${name} is present.`);
  }
  if (fs.existsSync(path.join(dir, '.venv'))) out.notes.push('A local .venv is present.');
  return out;
}

export async function projectInfo({ project = '', repo = '', sourceId = '', token = '' } = {}) {
  const local = localProject(project);
  const out = { ok: true, local, github: null, errors: [] };
  if (repo) {
    const remote = await githubProject({ repo, sourceId, token });
    if (remote.ok) out.github = remote;
    else out.errors.push(`GitHub: ${remote.error}`);
  }
  return out;
}

/* --------------------------------------------------------------- machine */

function run(command, args, { timeoutMs = 15000, maxBytes = 200 * 1024 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, code: -1, stdout: '', stderr: `${error.message}` });
      return;
    }
    let stdout = '';
    let stderr = '';
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < maxBytes) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr: `${error.message}`, killed });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && !killed, code, stdout, stderr, killed });
    });
  });
}

function powershell(script, options) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], options);
}

function parseJson(textValue) {
  const trimmed = String(textValue || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = Math.min(...['{', '['].map((ch) => {
      const at = trimmed.indexOf(ch);
      return at < 0 ? Infinity : at;
    }));
    if (!Number.isFinite(start)) return null;
    try {
      return JSON.parse(trimmed.slice(start));
    } catch {
      return null;
    }
  }
}

// One call, and only the cheap providers: Get-CimInstance Win32_Processor and
// Win32_OperatingSystem each cost over a second, while the per-process perf
// class already carries the total, and Get-PSDrive answers from .NET.
const MACHINE_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$p = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process
$total = ($p | Where-Object { $_.Name -eq '_Total' } | Select-Object -First 1).PercentProcessorTime
$procs = $p | Where-Object { $_.Name -ne '_Total' -and $_.Name -ne 'Idle' -and $_.Name -notlike 'WmiPrvSE*' } |
  Sort-Object PercentProcessorTime -Descending | Select-Object -First 12 Name,IDProcess,PercentProcessorTime,WorkingSetPrivate
if (@($procs).Count -eq 0) {
  # Some locked-down Windows images omit the PerfProc provider. Get-Process is
  # still available there and supplies process names and working sets even
  # when per-process CPU percentages are unavailable.
  $procs = Get-Process | Sort-Object CPU -Descending | Select-Object -First 12 @{Name='Name';Expression={$_.ProcessName}},@{Name='IDProcess';Expression={$_.Id}},@{Name='PercentProcessorTime';Expression={0}},@{Name='WorkingSetPrivate';Expression={$_.WorkingSet64}}
}
$disks = Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Used -ne $null } | Select-Object Name,Used,Free
[pscustomobject]@{ total = $total; procs = @($procs); disks = @($disks) } | ConvertTo-Json -Depth 3 -Compress
`;

function normaliseProcs(list) {
  const rows = Array.isArray(list) ? list : list ? [list] : [];
  return rows
    .map((row) => ({
      pid: Number(row.IDProcess ?? row.Id ?? row.pid ?? 0),
      name: String(row.Name ?? row.ProcessName ?? row.command ?? '').replace(/#\d+$/, ''),
      cpuPercent: Number(row.PercentProcessorTime ?? row.cpuPercent ?? row.pcpu ?? 0) || 0,
      memoryMb: Math.round((Number(row.WorkingSetPrivate ?? row.WorkingSet64 ?? row.rss ?? 0) || 0) / 1048576),
    }))
    .filter((row) => row.name && row.name !== 'Idle' && row.name !== '_Total');
}

export async function machineStats({ force = false } = {}) {
  const ttl = 4000;
  if (!force && machineCache && now() - machineAt < ttl) return machineCache;
  const started = Date.now();
  const base = {
    ok: true,
    at: now(),
    platform: `${os.platform()} ${os.release()}`,
    host: os.hostname(),
    cpus: os.cpus().length,
    uptimeSeconds: Math.round(os.uptime()),
    totalMemoryMb: Math.round(os.totalmem() / 1048576),
    freeMemoryMb: Math.round(os.freemem() / 1048576),
    node: process.version,
    pid: process.pid,
    cpuPercent: null,
    processes: [],
    disks: [],
    source: 'node',
    ms: 0,
  };
  if (IS_WINDOWS) {
    const result = await powershell(MACHINE_SCRIPT, { timeoutMs: 20000 });
    const parsed = parseJson(result.stdout);
    if (parsed) {
      base.source = 'powershell';
      const total = Number(parsed.total);
      if (Number.isFinite(total)) base.cpuPercent = Math.min(100, Math.round(total / Math.max(1, base.cpus)));
      base.processes = normaliseProcs(parsed.procs).slice(0, 12);
      const disks = Array.isArray(parsed.disks) ? parsed.disks : parsed.disks ? [parsed.disks] : [];
      base.disks = disks
        .filter((disk) => disk && disk.Name)
        .map((disk) => {
          const used = Number(disk.Used) || 0;
          const free = Number(disk.Free) || 0;
          return { id: `${disk.Name}:`, totalGb: Math.round((used + free) / 1073741824), freeGb: Math.round(free / 1073741824) };
        });
    } else {
      base.error = 'PowerShell did not return machine stats.';
      base.source = 'node';
    }
  } else {
    const result = await run('ps', ['-eo', 'pid,pcpu,pmem,comm', '--sort=-pcpu'], { timeoutMs: 8000 });
    base.processes = normaliseProcs(
      String(result.stdout || '')
        .split('\n')
        .slice(1)
        .map((line) => {
          const [pid, cpu, , ...rest] = line.trim().split(/\s+/);
          return { pid, Id: pid, cpuPercent: cpu, Name: rest.join(' '), rss: 0 };
        })
    ).slice(0, 15);
    base.cpuPercent = Math.min(100, Math.round(os.loadavg()[0] * 100 / Math.max(1, os.cpus().length)));
    base.source = 'ps';
  }
  if (base.totalMemoryMb) base.memoryPercent = Math.round(((base.totalMemoryMb - base.freeMemoryMb) / base.totalMemoryMb) * 100);
  base.busyProcesses = base.processes.filter((row) => row.cpuPercent >= 15).length;
  base.ms = Date.now() - started;
  machineCache = base;
  machineAt = now();
  return base;
}

export async function topProcesses({ sort = 'cpu', limit = 15 } = {}) {
  const stats = await machineStats({ force: true });
  const rows = [...stats.processes].sort((a, b) => (sort === 'memory' ? b.memoryMb - a.memoryMb : b.cpuPercent - a.cpuPercent));
  return { ok: true, sort, processes: rows.slice(0, Math.max(1, Math.min(50, Number(limit) || 15))), memoryPercent: stats.memoryPercent || null, cpuPercent: stats.cpuPercent };
}

/* ------------------------------------------------------------------ fixes */

// Commands are fixed strings. Anything that changes the computer is listed
// with its command but never executed from here: the person runs it.
const FIXES = [
  {
    id: 'node-version',
    title: 'Which Node is on PATH',
    problem: 'node missing or wrong version',
    readOnly: true,
    commands: ['node --version', process.platform === 'win32' ? 'where.exe node' : 'which node'],
    why: 'Names the exact interpreter a project will run on.',
  },
  {
    id: 'npm-doctor',
    title: 'npm dependencies resolve',
    problem: 'npm install, missing module, cannot find package',
    readOnly: false,
    commands: ['npm ls --depth=0'],
    why: 'A read-only listing; install itself is a change, so it is not run for you.',
  },
  {
    id: 'npm-cache',
    title: 'Clear a broken npm cache',
    problem: 'npm install fails, integrity check, ECACHE',
    readOnly: false,
    commands: ['npm cache verify', 'npm cache clean --force'],
    why: 'Verifying is safe; cleaning is a change and is left to you.',
  },
  {
    id: 'port-in-use',
    title: 'Who is holding a port',
    problem: 'EADDRINUSE, port already in use',
    readOnly: true,
    commands: ['netstat -ano | findstr :4317', 'tasklist /FI "PID eq <pid>"'],
    why: 'Shows the owning process; stopping it is your call.',
  },
  {
    id: 'listening',
    title: 'Everything listening on this machine',
    problem: 'unexpected server, port scan',
    readOnly: true,
    commands: ['netstat -ano | findstr LISTENING'],
    why: 'Read-only enumeration.',
  },
  {
    id: 'top-cpu',
    title: 'The busiest processes',
    problem: 'fan loud, slow computer, high CPU',
    readOnly: true,
    commands: [
      'powershell -NoProfile -Command "Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Sort-Object PercentProcessorTime -Descending | Select-Object -First 10 Name,IDProcess,PercentProcessorTime"',
    ],
    shell: 'cmd',
    why: 'The same numbers the Machine card shows.',
  },
  {
    id: 'memory',
    title: 'Memory pressure',
    problem: 'out of memory, slow, swapping',
    readOnly: true,
    commands: ['powershell -NoProfile -Command "Get-CimInstance Win32_OperatingSystem | Select-Object TotalVisibleMemorySize,FreePhysicalMemory"'],
    shell: 'cmd',
    why: 'Total and free physical memory, in kilobytes.',
  },
  {
    id: 'disk',
    title: 'Free space per drive',
    problem: 'disk full, ENOSPC',
    readOnly: true,
    commands: ['powershell -NoProfile -Command "Get-CimInstance Win32_LogicalDisk -Filter \'DriveType=3\' | Select-Object DeviceID,Size,FreeSpace"'],
    shell: 'cmd',
    why: 'Read-only.',
  },
  {
    id: 'python-venv',
    title: 'Python, pip and the venv',
    problem: 'python missing, pip broken, module not found',
    readOnly: true,
    commands: ['python --version', 'python -m pip --version', 'python -m pip check'],
    why: 'Checks the interpreter and dependency conflicts without changing anything.',
  },
  {
    id: 'tkinter',
    title: 'Tkinter is available',
    problem: 'tkinter missing, no module named tkinter',
    readOnly: true,
    commands: ['python -c "import tkinter; print(tkinter.TkVersion)"'],
    why: 'Prints the Tk version; the app view needs it.',
  },
  {
    id: 'git-state',
    title: 'Git state before a big change',
    problem: 'dirty tree, merge conflict, index.lock',
    readOnly: true,
    commands: ['git status --short', 'git log --oneline -5', 'git stash list'],
    why: 'Read-only; nothing is committed or stashed.',
  },
  {
    id: 'typescript',
    title: 'TypeScript compiler',
    problem: 'tsc not found, type check missing',
    readOnly: true,
    commands: ['npx --no-install tsc --version'],
    why: '`--no-install` means it will not download anything.',
  },
  {
    id: 'build-tools',
    title: 'C/C++ toolchain',
    problem: 'g++ not found, cannot compile',
    readOnly: true,
    commands: ['where g++', 'where cl'],
    why: 'Only reports whether a compiler exists.',
  },
  {
    id: 'console-health',
    title: 'This console answers',
    problem: 'console not responding, 4317',
    readOnly: true,
    commands: ['curl -s -o NUL -w "%{http_code}" http://127.0.0.1:4317/api/health'],
    shell: 'cmd',
    why: 'Loopback only.',
  },
];

export function listFixes({ problem = '', query = '' } = {}) {
  const needle = text(`${problem} ${query}`, 200).toLowerCase();
  // Every word has to appear somewhere, so “port in use” finds
  // “EADDRINUSE, port already in use” without needing the exact phrase.
  const words = needle.split(/[^a-z0-9+#.]+/i).filter((word) => word.length > 1);
  const fixes = FIXES.map((fix) => ({
    id: fix.id,
    title: fix.title,
    problem: fix.problem,
    commands: fix.commands,
    readOnly: fix.readOnly,
    why: fix.why,
    shell: fix.shell || 'cmd',
  }));
  if (!words.length) return fixes;
  return fixes.filter((fix) => {
    const haystack = `${fix.title} ${fix.problem} ${fix.why} ${fix.commands.join(' ')}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

export async function runFix({ id, confirm = false } = {}) {
  const fix = FIXES.find((entry) => entry.id === id);
  if (!fix) return { ok: false, error: 'No such fix.' };
  if (!fix.readOnly) {
    return { ok: false, manual: true, error: 'This one changes the computer, so it is listed but not run from here.', commands: fix.commands };
  }
  const results = [];
  for (const command of fix.commands) {
    if (command.includes('<pid>')) {
      results.push({ command, ok: false, skipped: 'Needs a PID: use the Machine card to find it.' });
      continue;
    }
    const started = Date.now();
    const result = fix.shell === 'cmd' ? await run('cmd.exe', ['/d', '/s', '/c', command], { timeoutMs: 25000 }) : await run(command.split(' ')[0], command.split(' ').slice(1), { timeoutMs: 25000 });
    const output = `${result.stdout || ''}${result.stderr ? `\n${result.stderr}` : ''}`.trim().slice(0, 4000);
    results.push({ command, ok: result.ok, code: result.code, ms: Date.now() - started, output, killed: result.killed || false });
  }
  return { ok: results.every((entry) => entry.ok), fix: { id: fix.id, title: fix.title }, results };
}

/* ------------------------------------------------------- reference paths */

function insideProject(full) {
  const rel = path.relative(ROOT, full);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isBroadRoot(full) {
  const parsed = path.parse(full);
  const depth = full.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).length;
  return full === parsed.root || (IS_WINDOWS && depth <= 1);
}

export function listRoots() {
  ensure();
  return [
    { id: 'project', label: 'This project', path: ROOT, builtin: true, broad: false, files: null },
    ...state.roots.map((root) => ({ ...root, builtin: false })),
  ];
}

export function addRoot({ path: input, label = '', confirm = false } = {}) {
  ensure();
  const raw = String(input || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) return { ok: false, error: 'A folder is required.' };
  const full = path.resolve(raw);
  if (!path.isAbsolute(raw)) return { ok: false, error: 'Use an absolute path, for example C:\\Projects or /home/me/notes.' };
  if (!fs.existsSync(full)) return { ok: false, error: `“${full}” does not exist.` };
  let stat;
  try {
    stat = fs.statSync(full);
  } catch (error) {
    return { ok: false, error: `“${full}” could not be read: ${error.message}` };
  }
  if (!stat.isDirectory()) return { ok: false, error: 'That is a file, not a folder. Add its folder instead.' };
  const broad = isBroadRoot(full);
  if (broad && confirm !== true) {
    return { ok: false, needsConfirm: true, broad: true, error: `“${full}” is a whole drive or user folder. Confirm that this is what you want to make readable.` };
  }
  if (state.roots.some((root) => path.resolve(root.path) === full)) return { ok: false, error: 'That folder is already a reference path.' };
  if (insideProject(full)) return { ok: false, error: 'That folder is already inside the project; open files there directly.' };
  const root = { id: uid('root'), label: text(label, 60) || path.basename(full) || full, path: full, broad, addedAt: now() };
  state.roots.push(root);
  save();
  return { ok: true, root, note: broad ? 'Readable by search and the document reader. Nothing outside the project is ever written.' : '' };
}

export function removeRoot(id) {
  ensure();
  if (id === 'project') return { ok: false, error: 'The project path cannot be removed.' };
  const before = state.roots.length;
  state.roots = state.roots.filter((root) => root.id !== id);
  if (state.roots.length === before) return { ok: false, error: 'No such reference path.' };
  save();
  return { ok: true, removed: id };
}

export function allowedRootFor(input) {
  ensure();
  const raw = String(input || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) return null;
  const full = path.resolve(raw);
  if (insideProject(full)) return { full, root: listRoots()[0] };
  for (const root of state.roots) {
    const rel = path.relative(root.path, full);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return { full, root };
  }
  return null;
}

/* ------------------------------------------------------------------ docs */

function extOf(file) {
  return path.extname(file).toLowerCase();
}

export async function readDocument({ file = '' } = {}) {
  const allowed = allowedRootFor(file);
  if (!allowed) {
    return { ok: false, error: 'That file is outside the project and outside every reference path. Add its folder first.', needsRoot: true };
  }
  const { full } = allowed;
  let stat;
  try {
    stat = fs.statSync(full);
  } catch (error) {
    return { ok: false, error: `“${full}” could not be read: ${error.message}` };
  }
  if (!stat.isFile()) return { ok: false, error: 'That is a folder, not a document.' };
  const ext = extOf(full);
  if (!DOC_EXT.has(ext)) return { ok: false, error: `“${ext || 'no extension'}” is not a readable document type here (text, code, markdown, JSON, CSV, DOCX).`, supported: [...DOC_EXT].sort() };
  if (stat.size > MAX_DOC) return { ok: false, error: `That document is ${Math.round(stat.size / 1024)} KB; the limit is ${Math.round(MAX_DOC / 1024)} KB.` };
  if (ext === '.docx') {
    const out = await readDocx(full, stat);
    if (out.ok) await noteRead(full, stat.size);
    return out;
  }
  try {
    const content = fs.readFileSync(full, 'utf8');
    await noteRead(full, stat.size);
    return { ok: true, file: full, name: path.basename(full), ext, bytes: stat.size, lines: content.split('\n').length, text: content.slice(0, MAX_DOC) };
  } catch (error) {
    return { ok: false, error: `“${full}” could not be decoded as text: ${error.message}` };
  }
}

// A document that was opened belongs in the “files” box. Kept out of the read
// path's failure modes: a recording problem must not fail a read.
async function noteRead(file, bytes) {
  try {
    const { noteDocument } = await import('./extraction.js');
    await noteDocument({ file, bytes });
  } catch {
    /* the board is a convenience */
  }
}

// `python` may be a store alias or missing from PATH, so the project's own
// interpreter is tried first and every candidate is actually run.
function pythonCandidates() {
  return [
    process.env.SIGHTLINE_PYTHON,
    path.join(ROOT, '.venv', 'Scripts', 'python.exe'),
    path.join(ROOT, '.venv', 'bin', 'python'),
    'python',
    'python3',
    'py',
  ].filter((candidate) => candidate && (!candidate.includes(path.sep) || fs.existsSync(candidate)));
}

async function readDocx(full, stat) {
  let last = null;
  for (const candidate of pythonCandidates()) {
    const result = await run(candidate, [DOC_READER, full], { timeoutMs: 20000, maxBytes: MAX_DOC });
    if (result.ok) {
      const content = result.stdout || '';
      return { ok: true, file: full, name: path.basename(full), ext: '.docx', bytes: stat.size, lines: content.split('\n').length, text: content.slice(0, MAX_DOC), format: 'docx', python: candidate };
    }
    last = result;
  }
  return { ok: false, error: `DOCX text could not be extracted: ${(last?.stderr || '').trim().slice(0, 300) || 'no python answered'}`, code: last?.code };
}

function collectFiles(rootPath, { limit = 400, maxDepth = 8 } = {}) {
  const files = [];
  const walk = (current, depth) => {
    if (files.length >= limit || depth > maxDepth) return;
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= limit) return;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path.join(current, entry.name), depth + 1);
      } else if (entry.isFile() && TEXT_EXT.has(path.extname(entry.name).toLowerCase())) {
        files.push(path.join(current, entry.name));
      }
    }
  };
  walk(rootPath, 0);
  return files;
}

export function searchDocs({ query = '', root = 'project', limit = 30, wholeWord = false } = {}) {
  const needle = String(query || '').trim();
  if (needle.length < 2) return { ok: false, error: 'Search for at least two characters.' };
  const roots = listRoots();
  const targets = root === 'all' ? roots : roots.filter((entry) => entry.id === root || path.resolve(entry.path) === path.resolve(String(root || '')));
  if (!targets.length) return { ok: false, error: 'No such reference path.' };
  const cap = Math.max(1, Math.min(MAX_HITS, Number(limit) || 30));
  const pattern = wholeWord ? new RegExp(`\\b${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i') : null;
  const hits = [];
  const scanned = { files: 0, bytes: 0 };
  for (const target of targets) {
    const files = collectFiles(target.path, { limit: Math.floor(MAX_FILES / Math.max(1, targets.length)) });
    for (const file of files) {
      if (hits.length >= cap) break;
      scanned.files += 1;
      let content;
      try {
        const stat = fs.statSync(file);
        if (stat.size > 1024 * 1024) continue;
        content = fs.readFileSync(file, 'utf8');
        scanned.bytes += stat.size;
      } catch {
        continue;
      }
      const lines = content.split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const match = pattern ? pattern.test(line) : line.toLowerCase().includes(needle.toLowerCase());
        if (!match) continue;
        // Show the words around the match: a minified line's first 200
        // characters are not where the answer is.
        const at = line.toLowerCase().indexOf(needle.toLowerCase());
        const from = Math.max(0, at - 60);
        const snippet = `${from > 0 ? '…' : ''}${line.slice(from, from + 200).trim()}`;
        hits.push({
          file,
          rootId: target.id,
          rootLabel: target.label,
          line: index + 1,
          text: snippet,
        });
        if (hits.length >= cap) break;
      }
    }
  }
  const byFile = new Map();
  for (const hit of hits) byFile.set(hit.file, (byFile.get(hit.file) || 0) + 1);
  return {
    ok: true,
    query: needle,
    root: root || 'project',
    hits,
    files: [...byFile.entries()].map(([file, count]) => ({ file, count })).sort((a, b) => b.count - a.count),
    scanned,
    truncated: hits.length >= cap,
  };
}

// Research without a model: search, then describe what was found and where the
// answer most likely lives. Every sentence is derived from the hits.
export function research({ query = '', roots: rootIds = ['project'], limit = 40 } = {}) {
  const needle = String(query || '').trim();
  if (needle.length < 2) return { ok: false, error: 'Give a topic of at least two characters.' };
  const list = Array.isArray(rootIds) && rootIds.length ? rootIds : ['project'];
  const perRoot = [];
  for (const root of list) {
    const found = searchDocs({ query: needle, root, limit });
    if (found.ok) perRoot.push({ root, hits: found.hits, files: found.files, scanned: found.scanned });
  }
  const allHits = perRoot.flatMap((entry) => entry.hits);
  if (!allHits.length) {
    return { ok: true, query: needle, found: 0, brief: `Nothing in ${list.length === 1 ? 'that path' : 'those paths'} mentions “${needle}”.`, files: [], hits: [] };
  }
  const files = perRoot.flatMap((entry) => entry.files);
  const top = [...files].sort((a, b) => b.count - a.count).slice(0, 5);
  const brief = [
    `${allHits.length} lines in ${files.length} files mention “${needle}”.`,
    `Most of it is in ${top.map((entry) => `${path.basename(entry.file)} (${entry.count})`).join(', ')}.`,
    `First line: ${allHits[0].text.slice(0, 160)}`,
  ].join(' ');
  return { ok: true, query: needle, found: allHits.length, files, hits: allHits.slice(0, Math.max(1, Math.min(MAX_HITS, limit))), brief, roots: perRoot.map((entry) => ({ root: entry.root, hits: entry.hits.length })) };
}

/* ---------------------------------------------------------------- summary */

export function sourcesState() {
  ensure();
  return {
    ok: true,
    sources: listSources(),
    roots: listRoots(),
    kinds: Object.entries(KINDS).map(([id, value]) => ({ id, label: value.label, baseUrl: value.baseUrl, probe: value.probe })),
    fixes: listFixes().length,
    docs: { read: true, search: true, docx: true },
    notes: [
      'Tokens are stored in data/workbench/sources.json (owner-only) and only the last four characters are returned.',
      'Nothing outside this project is ever written. Reads need a reference path.',
      'Fixes that change the computer are listed with their command but never run from here.',
    ],
  };
}
