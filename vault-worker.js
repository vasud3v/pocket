'use strict';

// Thin local-dev entry for the vault worker (Task 1.5). Production starts the
// same module inside the hub process when VAULT_WORKER_ENABLED=1. Never the
// production deployment answer; no new Actions job.

require('./bootstrap');
const { startVaultWorker } = require('./src/vault/worker');

if (process.env.VAULT_ENABLED !== '1') {
  console.error('[vault] set VAULT_ENABLED=1 and VAULT_WORKER_ENABLED=1 before starting vault-worker.');
  process.exit(1);
}
if (process.env.VAULT_WORKER_ENABLED !== '1') {
  console.error('[vault] set VAULT_WORKER_ENABLED=1 before starting vault-worker.');
  process.exit(1);
}

const worker = startVaultWorker({});
const shutdown = async () => {
  await worker.stop();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
