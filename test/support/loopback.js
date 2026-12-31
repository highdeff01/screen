import http from 'node:http';

function errorCode(error) {
  for (let current = error; current; current = current.cause) {
    if (current.code) return current.code;
  }
  return '';
}

/** Skip only when this runtime is explicitly denied loopback connections. */
export async function loopbackAvailable(t) {
  const server = http.createServer((_request, response) => response.end('ok'));
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    try {
      const response = await fetch(`http://127.0.0.1:${port}/probe`);
      if (!response.ok) throw new Error(`loopback probe returned HTTP ${response.status}`);
      return true;
    } catch (error) {
      if (['EACCES', 'EPERM'].includes(errorCode(error))) {
        t.skip(`loopback networking is denied by this runtime (${errorCode(error)})`);
        return false;
      }
      throw error;
    }
  } catch (error) {
    if (['EACCES', 'EPERM'].includes(errorCode(error))) {
      t.skip(`loopback networking is denied by this runtime (${errorCode(error)})`);
      return false;
    }
    throw error;
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
}
