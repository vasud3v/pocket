'use strict';

// Free-port helper for tests that boot real servers or fake services.
//
// The suite used to hard-code a port per file (3179, 3181, ... 3201). That is
// fine until something else holds the port: a leftover dev server, a test run
// that was Ctrl-C'd, or a previous suite run whose socket is still in
// TIME_WAIT on Windows. The spawned server then fails to bind while the
// health check silently succeeds against whatever else answers on that port —
// the exact failure multiUpload.test.js hit (its cap assertions saw the
// stranger's default limits, "200 instead of 429").
//
// Asking the OS for an ephemeral port removes the whole class. The bind/close
// has the usual tiny race window (another process can claim the port between
// close and reuse), but on a loopback test run that is far less likely than a
// hard-coded collision with anything left running on the machine.

const net = require('net');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

module.exports = { freePort };
