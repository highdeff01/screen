import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const FIXTURE = path.join(ROOT, 'test', `tmp-analyze-${process.pid}`);
const PROJECT = path.join(FIXTURE, 'proj');

const analyze = await import('../server/analyze.js');

fs.mkdirSync(path.join(PROJECT, 'src'), { recursive: true });
fs.writeFileSync(
  path.join(PROJECT, 'src', 'app.py'),
  [
    'import tkinter as tk',
    'from tkinter import ttk',
    'from .helpers import greet',
    'import missing_module',
    '',
    'class MainWindow:',
    '    def __init__(self):',
    '        self.root = tk.Tk()',
    '        self.label = ttk.Label(self.root, text="Ready")',
    '        self.label.grid(row=0, column=0)',
    '        self.button = tk.Button(self.root, text="Start", command=self.start)',
    '        self.button.grid(row=1, column=0)',
    '    def start(self):',
    '        return True',
    '    def unused(self):',
    '        pass',
    '',
    'def build():',
    '    return MainWindow()',
    '',
    'app = build()',
    'app.root.mainloop()',
  ].join('\n')
);
fs.writeFileSync(path.join(PROJECT, 'src', 'helpers.py'), 'def greet(name):\n    return f"hi {name}"\n');
fs.writeFileSync(
  path.join(PROJECT, 'src', 'client.js'),
  [
    "import { greet } from './helpers.js';",
    "import missing from './nope.js';",
    "export function run() { return greet('x'); }",
    'export const VERSION = 2;',
    "app.get('/health', (req, res) => res.send('ok'));",
  ].join('\n')
);
fs.writeFileSync(path.join(PROJECT, 'src', 'helpers.js'), 'export function greet(name) {\n  return `hi ${name}`;\n}\n');
fs.writeFileSync(
  path.join(PROJECT, 'index.html'),
  '<form id="login"><input id="email" name="email" /><button id="go" data-test="submit">Go</button></form><script src="./src/client.js"></script>'
);
fs.writeFileSync(
  path.join(PROJECT, 'engine.cpp'),
  ['#include <iostream>', '#include "local.h"', 'class Engine {', 'public:', '  int start(int a) {', '    return a;', '  }', '};', 'int main() { return 0; }'].join('\n')
);
fs.writeFileSync(path.join(PROJECT, 'types.ts'), 'export interface Job {\n  id: string;\n}\nexport type Mode = "a" | "b";\n');
fs.writeFileSync(
  path.join(PROJECT, 'package.json'),
  JSON.stringify({ name: 'proj', scripts: { test: 'node --test', start: 'node missing.js' }, dependencies: { express: '4.0.0' } })
);

test.after(() => {
  fs.rmSync(FIXTURE, { recursive: true, force: true });
});

const relProject = path.relative(ROOT, PROJECT).split(path.sep).join('/');
const read = (name) => fs.readFileSync(path.join(PROJECT, name), 'utf8');

test('python elements include functions, classes, tkinter widgets and layout', () => {
  const out = analyze.listElements(`${relProject}/src/app.py`, read('src/app.py'));
  assert.equal(out.language, 'python');
  const names = out.elements.map((element) => `${element.kind}:${element.name}`);
  assert.ok(names.includes('class:MainWindow'));
  assert.ok(names.includes('function:build'));
  assert.ok(names.includes('function:start'));
  assert.ok(names.includes('widget:label'));
  assert.ok(names.includes('widget:button'));
  assert.ok(names.includes('window:root'));
  assert.ok(names.includes('layout:label'));
  const button = out.elements.find((element) => element.name === 'button');
  assert.equal(button.text, 'Start');
  assert.equal(button.command, 'self.start');
  assert.match(button.detail, /Button/);
  assert.ok(out.notes.some((note) => /tkinter app/.test(note.text)));
  assert.ok(out.imports.some((item) => item.specifier === 'tkinter'));
});

test('javascript elements include exports, routes and imports', () => {
  const out = analyze.listElements(`${relProject}/src/client.js`, read('src/client.js'));
  assert.equal(out.language, 'javascript');
  const names = out.elements.map((element) => `${element.kind}:${element.name}`);
  assert.ok(names.includes('export:run'));
  assert.ok(names.includes('export:VERSION'));
  assert.ok(names.includes('route:GET /health'));
  assert.ok(out.imports.some((item) => item.specifier === './helpers.js'));
});

test('html elements are ids, test ids and controls', () => {
  const out = analyze.listElements(`${relProject}/index.html`, read('index.html'));
  assert.equal(out.language, 'html');
  const names = out.elements.map((element) => `${element.kind}:${element.name}`);
  assert.ok(names.includes('id:login'));
  assert.ok(names.includes('id:email'));
  assert.ok(names.includes('id:go'));
  assert.ok(names.includes('test-id:submit'));
  assert.ok(names.some((name) => name.startsWith('control:form')));
  assert.ok(out.imports.some((item) => item.specifier === './src/client.js'));
});

test('c++ and typescript are read structurally', () => {
  const cpp = analyze.listElements(`${relProject}/engine.cpp`, read('engine.cpp'));
  assert.equal(cpp.language, 'cpp');
  assert.ok(cpp.imports.some((item) => item.specifier === 'iostream'));
  assert.ok(cpp.elements.some((element) => element.kind === 'class' && element.name === 'Engine'));
  assert.ok(cpp.elements.some((element) => element.kind === 'function' && element.name === 'main'));
  assert.ok(!cpp.notes.some((note) => /no main/.test(note.text)));

  const ts = analyze.listElements(`${relProject}/types.ts`, read('types.ts'));
  assert.equal(ts.language, 'typescript');
  assert.ok(ts.elements.some((element) => element.kind === 'type' && element.name === 'Job'));
  assert.ok(ts.elements.some((element) => element.kind === 'type' && element.name === 'Mode'));
});

test('an edit that drops a function is reported as a removed feature', () => {
  const before = analyze.listElements('x.py', 'def keep():\n    pass\n\ndef drop():\n    pass\nclass Thing:\n    pass\n');
  const after = analyze.listElements('x.py', 'def keep():\n    return 1\nclass Thing:\n    pass\n');
  const diff = analyze.compareElements(before.elements, after.elements);
  assert.deepEqual(diff.removed.map((element) => element.name), ['drop']);
  assert.equal(diff.added.length, 0);
  assert.equal(diff.kept, 2);
});

test('a changed description is reported, not silently ignored', () => {
  const before = analyze.listElements('x.py', 'label = tk.Label(root, text="Old")\n');
  const after = analyze.listElements('x.py', 'label = tk.Label(root, text="New")\n');
  const diff = analyze.compareElements(before.elements, after.elements);
  assert.equal(diff.changed.length, 1);
  assert.match(diff.changed[0].from, /Old/);
  assert.match(diff.changed[0].to, /New/);
});

test('line changes are counted', () => {
  const diff = analyze.lineDiff('a\nb\n', 'a\nc\n');
  assert.deepEqual(diff.removed, ['b']);
  assert.deepEqual(diff.added, ['c']);
  assert.equal(diff.grew, 0);
});

test('the module graph finds a broken relative import and a real edge', () => {
  const graph = analyze.moduleGraph(ROOT, relProject);
  assert.equal(graph.ok, true);
  assert.ok(graph.edges.some((edge) => edge.from === 'src/client.js' && edge.to === 'src/helpers.js'));
  assert.ok(graph.missing.some((item) => item.specifier === './nope.js' && item.from === 'src/client.js'));
  assert.ok(graph.missing.some((item) => item.specifier === './helpers.js' || item.specifier === '.helpers'));
  assert.ok(!graph.missing.some((item) => item.specifier === 'tkinter'), 'the stdlib is not a broken reference');
  assert.ok(graph.nodes.length >= 4);
});

test('package.json problems are named', () => {
  const report = analyze.packageReport(ROOT, relProject);
  assert.equal(report.present, true);
  assert.ok(report.declared.includes('express'));
  assert.ok(report.problems.some((problem) => /missing\.js/.test(problem)));
});

test('two versions are compared by features and lines', () => {
  const out = analyze.compareVersions({
    file: 'x.py',
    before: 'def a():\n    pass\n\ndef b():\n    pass\n',
    after: 'def a():\n    return 2\n',
  });
  assert.equal(out.elements.removed.length, 1);
  assert.equal(out.elements.removed[0].name, 'b');
  assert.equal(out.before.lines, 6);
  assert.equal(out.after.lines, 3);
});
