// Reading source without a compiler: what a file defines, what it imports, and
// what an edit removed. Regex-level on purpose — it works for every language
// here, needs no toolchain, and never claims more than it can see.
import fs from 'node:fs';
import path from 'node:path';

const EXT_LANGUAGE = {
  '.py': 'python',
  '.pyw': 'python',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.html': 'html',
  '.htm': 'html',
  '.css': 'css',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.c': 'c',
  '.h': 'cpp',
  '.hpp': 'cpp',
  '.json': 'json',
  '.md': 'markdown',
  '.ps1': 'powershell',
};

export const SOURCE_EXTS = new Set(Object.keys(EXT_LANGUAGE).filter((ext) => !['.md', '.json'].includes(ext)));

export function detectLanguage(file) {
  return EXT_LANGUAGE[path.extname(String(file || '')).toLowerCase()] || 'text';
}

function lineOf(source, index) {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) if (source[i] === '\n') line += 1;
  return line;
}

function push(list, element) {
  const key = `${element.kind}:${element.name}`;
  if (list.some((item) => `${item.kind}:${item.name}` === key)) return;
  list.push(element);
}

/* ---------------------------------------------------------------- python */

function pythonElements(source) {
  const elements = [];
  const imports = [];
  const notes = [];
  const lines = source.split('\n');
  lines.forEach((line, index) => {
    const at = index + 1;
    let match = /^\s*def\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/.exec(line);
    if (match) push(elements, { kind: 'function', name: match[1], line: at, detail: `(${match[2].trim()})` });
    match = /^\s*class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?/.exec(line);
    if (match) push(elements, { kind: 'class', name: match[1], line: at, detail: match[2] ? `(${match[2].trim()})` : '' });
    match = /^\s*from\s+([.\w]+)\s+import\s+(.+)/.exec(line);
    if (match) imports.push({ specifier: match[1], names: match[2].trim(), line: at });
    match = /^\s*import\s+([.\w, ]+)/.exec(line);
    if (match) {
      for (const name of match[1].split(',')) {
        const clean = name.trim().split(/\s+as\s+/)[0];
        if (clean) imports.push({ specifier: clean, names: '', line: at });
      }
    }
    // Tkinter (and ttk/customtkinter) widgets: name = tk.Button(...), also
    // when the name lives on an object (self.label = ttk.Label(...)).
    match = /^\s*((?:[A-Za-z_]\w*\.)*)([A-Za-z_]\w*)\s*=\s*(?:tk|ttk|ctk|customtkinter|tkinter)\s*\.\s*([A-Za-z_]\w*)\s*\(/.exec(line);
    if (match) {
      const owner = match[1].replace(/\.$/, '');
      const text = /text\s*=\s*["']([^"']*)["']/.exec(line)?.[1] || '';
      const command = /command\s*=\s*([\w.]+)/.exec(line)?.[1] || '';
      const parent = /\(\s*(?:master\s*=\s*)?([A-Za-z_]\w*)/.exec(line.slice(line.indexOf('(')))?.[1] || '';
      elements.push({
        kind: 'widget',
        name: match[2],
        line: at,
        detail: [owner && `${owner}.${match[2]}`, match[3], text && `text=${text}`, command && `→${command}`, parent && `in ${parent}`]
          .filter(Boolean)
          .join(' '),
        widget: match[3],
        text,
        command,
        parent,
      });
    }
    const layout = /^\s*((?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*)\s*\.\s*(grid|pack|place)\s*\(/.exec(line);
    if (layout) {
      const target = layout[1].split('.').pop();
      push(elements, { kind: 'layout', name: target, line: at, detail: layout[2] });
    }
    match = /^\s*((?:[A-Za-z_]\w*\.)*)([A-Za-z_]\w*)\s*=\s*(tk|ttk|customtkinter|ctk)\s*\.\s*Tk\s*\(/.exec(line);
    if (match) elements.push({ kind: 'window', name: match[2], line: at, detail: `${match[3]} root` });
    if (/mainloop\s*\(\s*\)/.test(line)) notes.push({ at, text: 'the file starts an event loop (mainloop)' });
  });
  if (imports.some((item) => /^(tkinter|ttk|customtkinter)$/.test(item.specifier.split('.')[0]))) {
    notes.push({ at: 0, text: 'this is a tkinter app' });
  }
  return { elements, imports, notes };
}

/* ------------------------------------------------------------ javascript */

function javascriptElements(source, language) {
  const elements = [];
  const imports = [];
  const notes = [];
  const lines = source.split('\n');
  lines.forEach((line, index) => {
    const at = index + 1;
    let match = /^\s*export\s+(default\s+)?(async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (match) push(elements, { kind: 'export', name: match[3], line: at, detail: `${match[1] ? 'default ' : ''}function` });
    match = /^\s*export\s+(default\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (match) push(elements, { kind: 'export', name: match[3], line: at, detail: `${match[1] ? 'default ' : ''}${match[2]}` });
    match = /^\s*export\s+(default\s+)?(abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (match) push(elements, { kind: 'export', name: match[3], line: at, detail: 'class' });
    // Exported declarations are already counted above; these match only the
    // local ones, so one function is never listed twice.
    match = /^\s*class\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (match) push(elements, { kind: 'class', name: match[1], line: at, detail: '' });
    match = /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (match) push(elements, { kind: 'function', name: match[1], line: at, detail: '' });
    // routes and handlers are the parts a user actually feels missing
    match = /\b(?:app|router|server)\s*\.\s*(get|post|put|patch|delete|all)\s*\(\s*['"`]([^'"`]+)['"`]/.exec(line);
    if (match) push(elements, { kind: 'route', name: `${match[1].toUpperCase()} ${match[2]}`, line: at, detail: '' });
    match = /(?:import\s+(?:[^'"]*?\s+from\s+)?|require\s*\(\s*)['"]([^'"]+)['"]/.exec(line);
    if (match) imports.push({ specifier: match[1], names: '', line: at });
    if (/\b(?:ipcMain|ipcRenderer)\s*\.\s*(on|handle|send)\s*\(\s*['"]([^'"]+)['"]/.exec(line)) {
      const ipc = /\b(?:ipcMain|ipcRenderer)\s*\.\s*(on|handle|send)\s*\(\s*['"]([^'"]+)['"]/.exec(line);
      push(elements, { kind: 'channel', name: ipc[2], line: at, detail: ipc[1] });
    }
  });
  if (language === 'typescript') {
    lines.forEach((line, index) => {
      const match = /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (match) push(elements, { kind: 'type', name: match[1], line: index + 1, detail: '' });
    });
  }
  return { elements, imports, notes };
}

/* ------------------------------------------------------------------ html */

function htmlElements(source) {
  const elements = [];
  const imports = [];
  const notes = [];
  const tag = /<([a-zA-Z][\w-]*)\b([^>]*)>/g;
  let match;
  while ((match = tag.exec(source))) {
    const tagName = match[1].toLowerCase();
    const attrs = match[2] || '';
    const at = lineOf(source, match.index);
    const id = /\bid\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1];
    if (id) elements.push({ kind: 'id', name: id, line: at, detail: `<${tagName}>` });
    const dataName = /\bdata-(?:test|testid|qa)\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1];
    if (dataName) elements.push({ kind: 'test-id', name: dataName, line: at, detail: `<${tagName}>` });
    if (['button', 'form', 'input', 'select', 'textarea', 'a'].includes(tagName)) {
      const label = /(?:aria-label|name|placeholder|value)\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1] || id || '';
      elements.push({ kind: 'control', name: `${tagName}${label ? `:${label}` : ''}`, line: at, detail: attrs.trim().slice(0, 60) });
    }
    if (tagName === 'script') {
      const src = /\bsrc\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1];
      if (src) imports.push({ specifier: src, names: '', line: at });
    }
    if (tagName === 'link') {
      const href = /\bhref\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1];
      if (href && /\.css($|\?)/.test(href)) imports.push({ specifier: href, names: '', line: at });
    }
  }
  if (/<form\b/i.test(source)) notes.push({ at: 0, text: 'the page contains a form' });
  return { elements, imports, notes };
}

/* ------------------------------------------------------------------- css */

function cssElements(source) {
  const elements = [];
  const selector = /([^{}]+)\{/g;
  let match;
  while ((match = selector.exec(source))) {
    const text = match[1].trim();
    if (!text || text.startsWith('@') || text.includes(':') === false && text.split(/\s+/).length > 3) continue;
    const at = lineOf(source, match.index);
    const first = text.split(',')[0].trim();
    if (/^[.#][\w-]+/.test(first) || /^[a-z][\w-]*$/i.test(first)) {
      elements.push({ kind: 'selector', name: first.slice(0, 60), line: at, detail: text.length > 60 ? `${text.slice(0, 60)}…` : text });
    }
  }
  return { elements, imports: [], notes: [] };
}

/* -------------------------------------------------------------------- c */

function cppElements(source) {
  const elements = [];
  const imports = [];
  const notes = [];
  const lines = source.split('\n');
  lines.forEach((line, index) => {
    const at = index + 1;
    let match = /^\s*#\s*include\s*[<"]([^>"]+)[>"]/.exec(line);
    if (match) imports.push({ specifier: match[1], names: '', line: at, system: /</.test(line) });
    match = /^\s*(?:class|struct|union|enum)\s+([A-Za-z_]\w*)/.exec(line);
    if (match) push(elements, { kind: match[0].trim().split(/\s+/)[0], name: match[1], line: at, detail: '' });
    match = /^\s*(?:template\s*<[^>]*>\s*)?[A-Za-z_][\w:<>\*&\s]*?\s+([A-Za-z_]\w*)\s*\([^;{]*\)\s*\{/.exec(line);
    if (match && !/^\s*(?:if|for|while|switch|catch)\b/.test(line)) {
      push(elements, { kind: 'function', name: match[1], line: at, detail: '' });
    }
  });
  if (!/(int|void)\s+main\s*\(/.test(source)) notes.push({ at: 0, text: 'no main() in this file' });
  return { elements, imports, notes };
}

/* ------------------------------------------------------------------ json */

function jsonElements(source) {
  try {
    const parsed = JSON.parse(source);
    return {
      elements: Object.keys(parsed).map((key, index) => ({ kind: 'key', name: key, line: index + 1, detail: '' })),
      imports: [],
      notes: [],
    };
  } catch (error) {
    return { elements: [], imports: [], notes: [{ at: 0, text: `invalid JSON: ${error.message}` }] };
  }
}

/** Everything one file defines that someone could depend on. */
export function listElements(file, source = '') {
  const language = detectLanguage(file);
  const text = String(source || '');
  let found = { elements: [], imports: [], notes: [] };
  if (language === 'python') found = pythonElements(text);
  else if (language === 'javascript' || language === 'typescript') found = javascriptElements(text, language);
  else if (language === 'html') found = htmlElements(text);
  else if (language === 'css') found = cssElements(text);
  else if (language === 'cpp' || language === 'c') found = cppElements(text);
  else if (language === 'json') found = jsonElements(text);
  return {
    ok: true,
    file: String(file || ''),
    language,
    lines: text ? text.split('\n').length : 0,
    elements: found.elements,
    imports: found.imports,
    notes: found.notes,
  };
}

/* ---------------------------------------------------------------- compare */

const elementKey = (element) => `${element.kind}:${element.name}`;

/** What an edit removed, added or re-described. `removed` is the regression
 *  signal: those are the things a user could notice going missing. */
export function compareElements(before = [], after = []) {
  const beforeList = Array.isArray(before) ? before : [];
  const afterList = Array.isArray(after) ? after : [];
  const afterMap = new Map(afterList.map((element) => [elementKey(element), element]));
  const beforeMap = new Map(beforeList.map((element) => [elementKey(element), element]));
  const removed = beforeList.filter((element) => !afterMap.has(elementKey(element)));
  const added = afterList.filter((element) => !beforeMap.has(elementKey(element)));
  const changed = [];
  for (const element of beforeList) {
    const next = afterMap.get(elementKey(element));
    if (next && (next.detail || '') !== (element.detail || '')) {
      changed.push({ kind: element.kind, name: element.name, from: element.detail || '', to: next.detail || '', line: next.line });
    }
  }
  const kept = beforeList.length - removed.length;
  return { removed, added, changed, kept, before: beforeList.length, after: afterList.length };
}

/** Line-level changes, counted rather than reconstructed. */
export function lineDiff(before = '', after = '') {
  const a = String(before ?? '').split('\n');
  const b = String(after ?? '').split('\n');
  const counts = new Map();
  for (const line of a) {
    const key = line;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  for (const line of b) {
    const key = line;
    counts.set(key, (counts.get(key) || 0) - 1);
  }
  const removed = [];
  const added = [];
  for (const [line, delta] of counts) {
    if (delta > 0) for (let i = 0; i < delta; i += 1) removed.push(line);
    if (delta < 0) for (let i = 0; i < -delta; i += 1) added.push(line);
  }
  return {
    added: added.filter((line) => line.trim()),
    removed: removed.filter((line) => line.trim()),
    addedCount: added.filter((line) => line.trim()).length,
    removedCount: removed.filter((line) => line.trim()).length,
    grew: b.length - a.length,
  };
}

/* ----------------------------------------------------------- module graph */

const RESOLVE_EXTS = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.json', '.css', '.html'];

// Python ships these; an unresolved one is not a broken project reference.
const PY_STDLIB = new Set([
  'json', 'os', 'sys', 're', 'time', 'math', 'datetime', 'pathlib', 'typing', 'dataclasses', 'collections',
  'itertools', 'functools', 'subprocess', 'threading', 'asyncio', 'random', 'csv', 'sqlite3', 'unittest',
  'logging', 'argparse', 'shutil', 'glob', 'io', 'uuid', 'hashlib', 'base64', 'urllib', 'http', 'socket',
  'tempfile', 'traceback', 'warnings', 'copy', 'enum', 'abc', 'contextlib', 'inspect', 'importlib', 'textwrap',
  'string', 'struct', 'platform', 'getpass', 'webbrowser', 'tkinter', 'queue', 'signal', 'stat', 'secrets',
  'pickle', 'cmath', 'decimal', 'fractions', 'heapq', 'bisect', 'array', 'types', 'operator', 'difflib',
]);

function isBare(spec) {
  return spec && !spec.startsWith('.') && !spec.startsWith('/') && !path.isAbsolute(spec);
}

/** Resolve one import specifier to a file inside the project, or report why not. */
export function resolveImport(specifier, fromFile, projectRoot) {
  const spec = String(specifier || '').split('?')[0].split('#')[0];
  if (!spec) return null;
  const fromDir = path.dirname(path.join(projectRoot, fromFile));
  if (spec.startsWith('.')) {
    const base = path.resolve(fromDir, spec);
    if (fs.existsSync(base) && fs.statSync(base).isFile()) return path.relative(projectRoot, base).split(path.sep).join('/');
    for (const ext of RESOLVE_EXTS) if (fs.existsSync(base + ext)) return path.relative(projectRoot, base + ext).split(path.sep).join('/');
    for (const ext of RESOLVE_EXTS) {
      const index = path.join(base, `index${ext}`);
      if (fs.existsSync(index)) return path.relative(projectRoot, index).split(path.sep).join('/');
    }
    return null;
  }
  // Python-style absolute module paths, then a bare path relative to the root.
  const asPath = spec.replace(/\./g, '/');
  for (const candidate of [spec, asPath]) {
    const base = path.join(projectRoot, candidate);
    if (fs.existsSync(base) && fs.statSync(base).isFile()) return candidate;
    for (const ext of RESOLVE_EXTS) if (fs.existsSync(base + ext)) return path.relative(projectRoot, base + ext).split(path.sep).join('/');
    if (fs.existsSync(path.join(base, '__init__.py'))) return path.relative(projectRoot, path.join(base, '__init__.py')).split(path.sep).join('/');
  }
  return null;
}

function walkSourceFiles(root, dir, out, depth = 0) {
  if (depth > 4 || out.length > 400) return;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (['.git', 'node_modules', '.venv', 'data', '__pycache__', 'dist', 'build', '.next'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkSourceFiles(root, full, out, depth + 1);
    else if (SOURCE_EXTS.has(path.extname(entry.name).toLowerCase())) out.push(path.relative(root, full).split(path.sep).join('/'));
  }
}

/**
 * Who imports whom, what points at nothing, and which files form a cycle.
 * `missing` is the compatibility list: an edit that breaks a path shows up here.
 */
export function moduleGraph(projectRoot, project = '') {
  const root = path.join(projectRoot, project);
  if (!fs.existsSync(root)) return { ok: false, error: 'No such project folder.' };
  const files = [];
  walkSourceFiles(root, root, files);
  const nodes = files.map((file) => ({ file, language: detectLanguage(file), imports: 0 }));
  const byFile = new Map(nodes.map((node) => [node.file, node]));
  const edges = [];
  const missing = [];
  for (const file of files) {
    let source = '';
    try {
      source = fs.readFileSync(path.join(root, file), 'utf8');
    } catch {
      continue;
    }
    const { imports } = listElements(file, source);
    for (const item of imports) {
      const spec = item.specifier;
      if (!spec) continue;
      const resolved = resolveImport(spec, file, root);
      if (resolved && byFile.has(resolved)) {
        edges.push({ from: file, to: resolved, specifier: spec, line: item.line });
        byFile.get(file).imports += 1;
      } else if (spec.startsWith('.')) {
        missing.push({ from: file, specifier: spec, line: item.line, why: 'relative path does not resolve' });
      } else if (detectLanguage(file) === 'python' && !PY_STDLIB.has(spec.split('.')[0])) {
        // A python import with no file is a real break, unless it is the stdlib.
        missing.push({ from: file, specifier: spec, line: item.line, why: 'module was not found in this project' });
      }
    }
  }
  // External packages that are imported but not declared, and declared but unused.
  const declared = new Set();
  const pkgFile = path.join(root, 'package.json');
  if (fs.existsSync(pkgFile)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      for (const name of Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) })) declared.add(name);
    } catch {
      /* a broken manifest is reported by packageReport */
    }
  }
  const external = [...new Set(edges.map((edge) => edge.specifier).filter((spec) => isBare(spec)))];
  const undeclared = external.filter((spec) => {
    const pkgName = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
    return declared.size > 0 && !declared.has(pkgName) && !/^(node:|fs|path|http|https|url|os|crypto|util|events|stream|child_process|assert|zlib|net|tty)$/.test(spec);
  });

  const cycles = [];
  const state = new Map();
  const visit = (file, stack) => {
    if (state.get(file) === 'done') return;
    if (state.get(file) === 'open') {
      const start = stack.indexOf(file);
      if (start >= 0) cycles.push([...stack.slice(start), file]);
      return;
    }
    state.set(file, 'open');
    for (const edge of edges.filter((item) => item.from === file)) visit(edge.to, [...stack, file]);
    state.set(file, 'done');
  };
  for (const file of files) visit(file, []);

  const importedSomething = new Set(edges.map((edge) => edge.to));
  return {
    ok: true,
    project: path.relative(projectRoot, root).split(path.sep).join('/'),
    nodes,
    edges,
    missing,
    cycles: cycles.slice(0, 10),
    undeclared,
    declared: [...declared],
    orphans: files.filter((file) => !importedSomething.has(file)).slice(0, 40),
  };
}

/** npm-level compatibility: what the manifest promises and what the code uses. */
export function packageReport(projectRoot, project = '') {
  const root = path.join(projectRoot, project);
  const file = path.join(root, 'package.json');
  if (!fs.existsSync(file)) return { ok: true, present: false, scripts: {}, declared: [], problems: [] };
  const problems = [];
  let pkg = {};
  try {
    pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return { ok: true, present: true, scripts: {}, declared: [], problems: [`package.json does not parse: ${error.message}`] };
  }
  const declared = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) });
  const scripts = pkg.scripts || {};
  if (scripts.test && fs.existsSync(root) && !fs.existsSync(path.join(root, 'node_modules'))) {
    problems.push('scripts.test is declared but node_modules is missing — install before the first test.');
  }
  for (const [name, command] of Object.entries(scripts)) {
    if (/node\s+([^\s&|;]+\.(?:js|mjs|cjs))/.test(command)) {
      const target = /node\s+([^\s&|;]+\.(?:js|mjs|cjs))/.exec(command)[1];
      if (!fs.existsSync(path.join(root, target))) problems.push(`scripts.${name} runs ${target}, which does not exist.`);
    }
  }
  if (!pkg.name) problems.push('package.json has no name.');
  return { ok: true, present: true, name: pkg.name || '', scripts, declared, problems };
}

/** Compare two versions of the same file, by elements first and lines second. */
export function compareVersions({ before = '', after = '', file = '' } = {}) {
  const a = listElements(file, before);
  const b = listElements(file, after);
  return {
    ok: true,
    file,
    language: a.language,
    elements: compareElements(a.elements, b.elements),
    lines: lineDiff(before, after),
    before: { lines: a.lines, elements: a.elements.length },
    after: { lines: b.lines, elements: b.elements.length },
  };
}
