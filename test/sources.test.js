// Sources: outside connections, this machine, reference paths and documents.
//
// The network tests use a local HTTP server on a random loopback port, so no
// external service is contacted and no real token is needed.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { loopbackAvailable } from './support/loopback.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sources-test-'));
process.env.SIGHTLINE_WORKBENCH_DATA = path.join(TMP, 'data');
const docsDir = path.join(TMP, 'docs');
fs.mkdirSync(docsDir, { recursive: true });
fs.writeFileSync(path.join(docsDir, 'notes.md'), '# Plan\n\nThe rollout needs a rollback path.\n');
fs.writeFileSync(path.join(docsDir, 'todo.txt'), 'rollback path is missing\nsecond line\n');

const src = await import('../server/sources.js');

let server = null;
let baseUrl = '';
const seen = [];

await (async () => {
  server = http.createServer((req, res) => {
    seen.push({ path: req.url, auth: req.headers.authorization || '' });
    const json = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/echo') return json(200, { ok: true, path: url.pathname, auth: req.headers.authorization || '', query: Object.fromEntries(url.searchParams) });
    if (url.pathname === '/api/locked') return json(401, { message: 'bad token' });
    if (url.pathname === '/repos/me/demo') {
      return json(200, {
        full_name: 'me/demo',
        description: 'a demo project',
        private: true,
        stargazers_count: 3,
        forks_count: 1,
        open_issues_count: 2,
        language: 'JavaScript',
        default_branch: 'main',
        updated_at: '2026-01-02T03:04:05Z',
        topics: ['demo'],
        html_url: 'https://github.com/me/demo',
      });
    }
    if (url.pathname === '/repos/me/demo/commits') return json(200, [{ sha: 'abcdef1234567', commit: { message: 'first line\nbody', author: { name: 'Dan', date: '2026-01-01T00:00:00Z' } } }]);
    if (url.pathname === '/repos/me/demo/languages') return json(200, { JavaScript: 1234 });
    if (url.pathname === '/repos/me/demo/issues') return json(200, [{ number: 7, title: 'a real issue', labels: [{ name: 'bug' }] }, { number: 8, title: 'a pull request', pull_request: {} }]);
    if (url.pathname === '/repos/me/demo/branches') return json(200, [{ name: 'main' }, { name: 'dev' }]);
    if (url.pathname === '/models') return json(200, { data: [{ id: 'gpt-4o' }, { id: 'text-embedding-3-small' }] });
    return json(404, { message: 'not here' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
})();

after(() => {
  server?.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('a token is stored locally but never handed back', () => {
  const created = src.createSource({ name: 'work GitHub', kind: 'github', token: 'ghp_secret_value_9876' });
  assert.equal(created.ok, true, created.error);
  assert.equal(created.source.baseUrl, 'https://api.github.com');
  assert.equal(created.source.tokenSet, true);
  assert.equal(created.source.tokenHint, '••••9876');
  const asJson = JSON.stringify(src.listSources());
  assert.ok(!asJson.includes('ghp_secret_value_9876'), 'the token must not be in the list payload');
  const onDisk = fs.readFileSync(path.join(TMP, 'data', 'sources.json'), 'utf8');
  assert.ok(onDisk.includes('ghp_secret_value_9876'), 'it is on disk, where it belongs');
});

test('a connection cannot be pointed at another host or climb out of its base', async (t) => {
  if (!(await loopbackAvailable(t))) return;
  assert.match(src.createSource({ name: 'bad scheme', kind: 'github', baseUrl: 'ftp://example.com' }).error, /http/i);
  assert.match(src.createSource({ name: 'with credentials', kind: 'github', baseUrl: 'https://me:pw@example.com' }).error, /token/i);

  const absolute = src.createSource({ name: 'absolute probe', kind: 'github', baseUrl, probe: 'https://evil.example/x' });
  assert.equal(absolute.ok, true, absolute.error);
  const jumped = await src.testSource(absolute.source.id);
  assert.equal(jumped.ok, false);
  assert.match(jumped.error, /path, not a full URL/i);

  const climbing = src.createSource({ name: 'climbing probe', kind: 'github', baseUrl, probe: '../../etc' });
  assert.equal(climbing.ok, true, climbing.error);
  const out = await src.testSource(climbing.source.id);
  assert.equal(out.ok, false);
  assert.match(out.error, /climb/i);
});

test('a connection test carries the token and reports a refusal in words', async (t) => {
  if (!(await loopbackAvailable(t))) return;
  const created = src.createSource({ name: 'echo', kind: 'openai', baseUrl, token: 'tok_123456789', probe: '/api/echo' });
  assert.equal(created.ok, true, created.error);
  const out = await src.testSource(created.source.id);
  assert.equal(out.ok, true, out.error);
  const last = seen.at(-1);
  assert.equal(last.path, '/api/echo');
  assert.equal(last.auth, 'Bearer tok_123456789');
  assert.equal(out.connection.lastStatus.ok, true);

  const locked = src.createSource({ name: 'locked', kind: 'openai', baseUrl, token: 'bad', probe: '/api/locked' });
  const refused = await src.testSource(locked.source.id);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /401/);
  assert.match(refused.detail, /refused/i);
});

test('a repository is read as a project card', async (t) => {
  if (!(await loopbackAvailable(t))) return;
  const created = src.createSource({ name: 'stub GitHub', kind: 'github', baseUrl });
  const out = await src.githubProject({ repo: 'https://github.com/me/demo.git', sourceId: created.source.id });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.repo.fullName, 'me/demo');
  assert.equal(out.repo.stars, 3);
  assert.equal(out.repo.private, true);
  assert.equal(out.commits[0].sha, 'abcdef1');
  assert.equal(out.commits[0].message, 'first line');
  assert.deepEqual(out.issues.map((issue) => issue.number), [7], 'pull requests are not issues');
  assert.equal(out.branchCount, 2);
  assert.deepEqual(out.errors, []);

  const bad = await src.githubProject({ repo: 'not a repo', sourceId: created.source.id });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /owner\/name/);
});

test('an openai connection lists its models', async (t) => {
  if (!(await loopbackAvailable(t))) return;
  const created = src.createSource({ name: 'stub OpenAI', kind: 'openai', baseUrl });
  const out = await src.openaiInfo({ sourceId: created.source.id });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.count, 2);
  assert.ok(out.chat.includes('gpt-4o'));
});

test('machine stats are real numbers from this computer', async () => {
  const stats = await src.machineStats({ force: true });
  assert.equal(stats.ok, true);
  assert.ok(stats.totalMemoryMb > 0);
  assert.ok(stats.cpus >= 1);
  assert.ok(Array.isArray(stats.processes) && stats.processes.length > 0, `no processes: ${stats.error || ''}`);
  assert.ok(stats.processes.every((row) => typeof row.name === 'string' && row.name.length > 0));
  assert.ok(stats.processes.some((row) => Number.isFinite(row.memoryMb)));
  assert.ok(['powershell', 'ps', 'node'].includes(stats.source));
});

test('processes can be ordered by memory', async () => {
  const out = await src.topProcesses({ sort: 'memory', limit: 5 });
  assert.equal(out.ok, true);
  assert.ok(out.processes.length <= 5);
  const memory = out.processes.map((row) => row.memoryMb);
  assert.deepEqual(memory, [...memory].sort((a, b) => b - a));
});

test('fixes are listed with commands, and only the safe ones run', async () => {
  const listed = src.listFixes({ problem: 'port in use' });
  assert.ok(listed.some((fix) => fix.id === 'port-in-use'));
  const all = src.listFixes();
  assert.ok(all.length >= 10);
  assert.ok(all.every((fix) => fix.commands.length > 0 && typeof fix.readOnly === 'boolean'));

  const manual = await src.runFix({ id: 'npm-cache' });
  assert.equal(manual.ok, false);
  assert.equal(manual.manual, true);
  assert.ok(manual.commands.length > 0);

  const ran = await src.runFix({ id: 'node-version' });
  assert.equal(ran.ok, true, JSON.stringify(ran.results));
  assert.ok(ran.results.some((result) => /v\d+\./.test(result.output)), JSON.stringify(ran.results));
  assert.equal(await src.runFix({ id: 'nope' }).then((out) => out.ok), false);
});

test('a reference path is required before a file outside the project is read', async () => {
  const outside = await src.readDocument({ file: path.join(docsDir, 'notes.md') });
  assert.equal(outside.ok, false);
  assert.equal(outside.needsRoot, true);

  assert.match(src.addRoot({ path: 'docs' }).error, /absolute/i);
  assert.equal(src.addRoot({ path: path.join(docsDir, 'missing') }).ok, false);
  assert.equal(src.addRoot({ path: path.join(docsDir, 'notes.md') }).ok, false);

  const added = src.addRoot({ path: docsDir, label: 'Notes' });
  assert.equal(added.ok, true, added.error);
  assert.ok(src.listRoots().some((root) => root.path === docsDir));

  const doubled = src.addRoot({ path: docsDir });
  assert.equal(doubled.ok, false, 'the same folder is not added twice');

  const read = await src.readDocument({ file: path.join(docsDir, 'notes.md') });
  assert.equal(read.ok, true, read.error);
  assert.match(read.text, /rollback path/);
});

test('a whole drive needs a deliberate confirmation', () => {
  const drive = path.parse(docsDir).root;
  const refused = src.addRoot({ path: drive });
  assert.equal(refused.ok, false);
  assert.equal(refused.needsConfirm, true);
  const confirmed = src.addRoot({ path: drive, label: 'everything', confirm: true });
  assert.equal(confirmed.ok, true, confirmed.error);
  if (confirmed.ok) src.removeRoot(confirmed.root.id);
});

test('a document search finds lines, and research describes where they are', async () => {
  const found = src.searchDocs({ query: 'rollback', root: 'all', limit: 100 });
  assert.equal(found.ok, true, found.error);
  assert.ok(found.hits.length >= 2, JSON.stringify(found.hits));
  assert.ok(found.hits.every((hit) => hit.line >= 1 && /rollback/i.test(hit.text)));
  assert.ok(found.hits.some((hit) => hit.file.startsWith(docsDir)), 'the reference path is searched too');
  assert.ok(found.files.length >= 2);
  assert.equal(src.searchDocs({ query: 'r' }).ok, false);

  const brief = src.research({ query: 'rollback', roots: ['all'], limit: 20 });
  assert.equal(brief.ok, true);
  assert.ok(brief.found >= 2);
  assert.match(brief.brief, /rollback/);
  assert.ok(brief.files.length >= 1);
});

test('a docx is read through its own xml part', async () => {
  const docx = path.join(docsDir, 'brief.docx');
  const script = `
import sys, zipfile
xml = '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Release brief</w:t></w:r></w:p><w:p><w:r><w:t>The rollback path is documented.</w:t></w:r></w:p></w:body></w:document>'
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('word/document.xml', xml)
`;
  const scriptPath = path.join(TMP, 'make-docx.py');
  fs.writeFileSync(scriptPath, script);
  const python = [path.join(process.cwd(), '.venv', 'Scripts', 'python.exe'), 'python'].find((candidate) => !candidate.includes(path.sep) || fs.existsSync(candidate));
  const made = spawnSync(python, [scriptPath, docx]);
  assert.equal(made.status, 0, made.error?.message || made.stderr?.toString() || 'python could not build the docx');
  const out = await src.readDocument({ file: docx });
  assert.equal(out.ok, true, out.error);
  assert.match(out.text, /Release brief/);
  assert.match(out.text, /rollback path is documented/);
});

test('a folder inside the project is not a reference path, and sources state is summarised', () => {
  // Keep this summary check independent from the optional HTTP-backed source
  // tests above; restricted runtimes skip those connection probes.
  src.createSource({ name: 'summary GitHub', kind: 'github' });
  src.createSource({ name: 'summary OpenCode', kind: 'opencode' });
  src.createSource({ name: 'summary OpenAI', kind: 'openai' });
  assert.match(src.addRoot({ path: process.cwd() }).error, /inside the project/i);
  const state = src.sourcesState();
  assert.equal(state.ok, true);
  assert.ok(state.sources.length >= 3);
  assert.ok(state.kinds.some((kind) => kind.id === 'github'));
  assert.ok(state.kinds.some((kind) => kind.id === 'opencode'));
  assert.equal(state.kinds.some((kind) => kind.id === 'rest'), false, 'the unverified custom REST kind is gone');
  assert.equal(src.createSource({ name: 'odd kind', kind: 'rest' }).source.kind, 'github', 'an unknown kind falls back to GitHub');
  assert.ok(state.roots.some((root) => root.builtin));
  assert.ok(state.notes.length >= 2);
});
