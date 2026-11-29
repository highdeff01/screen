/**
 * Where the console goes when the port it wanted is taken.
 *
 * A taken port is normal — another console instance or another app is bound to
 * it — so the console walks up a short range instead of ending the process. The
 * range has to end somewhere: once every port in it is taken the console stops
 * with the range in its message, because a silent retry loop would hang behind a
 * port nobody can reach. This is the rule on its own, so that ending is testable
 * without binding twenty sockets.
 */

/** How many ports one console tries before it gives up. */
export const PORT_ATTEMPTS = 20;

/** The last port a TCP listener can take. */
export const MAX_PORT = 65535;

/**
 * The next step after an `EADDRINUSE`.
 *
 * `{ exhausted: true, message }` means stop: the message names the range that
 * was tried. Otherwise `{ next, message }` is the port to try, and the line to
 * say about it.
 */
export function portTaken({ port, startPort, attempts = PORT_ATTEMPTS, maxPort = MAX_PORT } = {}) {
  const first = Math.max(1, Math.floor(Number(startPort) || 0));
  const at = Math.max(1, Math.floor(Number(port) || 0));
  const tries = Math.max(1, Math.floor(Number(attempts) || PORT_ATTEMPTS));
  if (at - first + 1 >= tries || at >= maxPort) {
    return {
      exhausted: true,
      next: null,
      message: `Ports ${first}-${Math.min(at, maxPort)} are all in use — start on a free one: PORT=<port> npm start`,
    };
  }
  return {
    exhausted: false,
    next: at + 1,
    message: `Port ${at} is already in use — trying ${at + 1}.`,
  };
}
