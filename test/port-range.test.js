/**
 * The console's port range, at its end.
 *
 * Twenty ports is the whole budget: a screen full of busy ports must end the
 * console with the range in the message, not leave it retrying somewhere nobody
 * is listening. The rule is a pure function, so the exhausted case is tested
 * without binding a single socket.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { portTaken, PORT_ATTEMPTS, MAX_PORT } from '../server/port-range.js';

test('a twenty-port range gives up on its last port, naming the range', () => {
  const startPort = 57340;
  const last = startPort + PORT_ATTEMPTS - 1;
  const retries = [];
  let port = startPort;
  for (let attempt = 1; attempt <= PORT_ATTEMPTS; attempt++) {
    const plan = portTaken({ port, startPort, attempts: PORT_ATTEMPTS });
    if (plan.exhausted) {
      assert.equal(attempt, PORT_ATTEMPTS, 'the range lasts exactly its twenty ports');
      assert.equal(plan.next, null, 'nothing else is proposed');
      assert.match(plan.message, new RegExp(`Ports ${startPort}-${last} are all in use`));
      assert.match(plan.message, /PORT=<port>/, 'and the message says how to start it somewhere else');
      break;
    }
    retries.push(plan.message);
    assert.equal(plan.next, port + 1);
    port = plan.next;
  }
  assert.equal(retries.length, PORT_ATTEMPTS - 1, 'the first nineteen ports are retried');
  assert.equal(port, last, 'the walk reached the last port of the range');
});

test('every port but the last one is a retry, and the last is the end', () => {
  const startPort = 4400;
  const last = startPort + PORT_ATTEMPTS - 1;
  assert.deepEqual(portTaken({ port: startPort, startPort }), {
    exhausted: false,
    next: startPort + 1,
    message: `Port ${startPort} is already in use — trying ${startPort + 1}.`,
  });
  assert.equal(portTaken({ port: last - 1, startPort }).exhausted, false);
  const end = portTaken({ port: last, startPort });
  assert.equal(end.exhausted, true);
  assert.match(end.message, new RegExp(`Ports ${startPort}-${last}`));
});

test('the last possible port ends the range too, and the console uses this rule', () => {
  const end = portTaken({ port: MAX_PORT, startPort: MAX_PORT, attempts: PORT_ATTEMPTS });
  assert.equal(end.exhausted, true, 'there is no port 65536 to try');
  assert.match(end.message, /Ports 65535-65535 are all in use/);

  // index.js cannot be imported without starting a console, so the wiring is
  // checked at the source: the listener asks this rule and exits on its answer.
  const source = fs.readFileSync(path.join(process.cwd(), 'server', 'index.js'), 'utf8');
  assert.match(source, /const plan = portTaken\(\{ port: PORT, startPort: START_PORT/);
  assert.match(source, /if \(plan\.exhausted\)/);
  assert.match(source, /console\.error\(plan\.message\)/);
  assert.match(source, /process\.exit\(1\)/);
});
