import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'store-seed-test-'));
process.chdir(tempRoot);
fs.mkdirSync(path.join(tempRoot, 'data'), { recursive: true });
fs.writeFileSync(path.join(tempRoot, 'data', 'db.json'), JSON.stringify({ settings: { presenterSettleMs: 2000 } }));
const store = await import(pathToFileURL(path.join(root, 'server/store.js')).href);

after(() => {
  try {
    store.flush();
  } finally {
    process.chdir(root);
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('a seeded store keeps the documented default admin login', () => {
  const admin = store.db().admin;
  assert.equal(admin.username, 'admin');
  assert.equal(admin.mustChange, true, 'the default login still asks to be changed');
  assert.equal(
    admin.hash,
    scryptSync('sightline-admin', admin.salt, 64).toString('hex'),
    'the seed hash is the documented default password under its salt'
  );
});

test('the previous two-second presenter default is migrated to the faster settle window', () => {
  assert.equal(store.db().settings.presenterSettleMs, 250);
});
