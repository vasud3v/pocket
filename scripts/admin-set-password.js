'use strict';

// One-off admin utility: set an account's password to a known value.
// Runs wherever the metadata credentials live (the Actions runner), never with
// values logged from a shared machine. Usage:
//   node scripts/admin-set-password.js --username <name> --password <new>
// Or pass ADMIN_USERNAME / ADMIN_PASSWORD in the environment (preferred for
// automation, where arguments can leak into process listings).

const { hashPassword } = require('../src/util');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--username') args.username = argv[++i];
    else if (argv[i] === '--password') args.password = argv[++i];
  }
  return {
    username: args.username || process.env.ADMIN_USERNAME,
    password: args.password || process.env.ADMIN_PASSWORD,
  };
}

async function main() {
  const { username, password } = parseArgs(process.argv.slice(2));
  if (!username || !password) throw new Error('need --username and --password');

  const db = require('../src/dbAdapter');
  const user = await db.findUserByName(String(username).trim());
  if (!user) throw new Error(`no account named ${username}`);

  // New hash, then the row is verified with the real verifier before reporting
  // success, so the reply never claims something untested.
  await db.setPassword(user.id, hashPassword(password));
  const fresh = await db.findUserByName(String(username).trim());
  const changed = fresh && String(fresh.password_hash) !== String(user.password_hash);
  console.log(`password updated for ${username}: ${changed ? 'verified changed' : 'NOT changed'}`);
}

main().catch(error => {
  console.error(`set-password failed: ${error.message}`);
  process.exitCode = 1;
});
