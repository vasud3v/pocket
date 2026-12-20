'use strict';

// One-time Telegram login — run this ON YOUR OWN MACHINE, never in CI.
//
// Telegram user sessions cannot be created head-less: the account needs a phone
// number, an SMS/app code, and (if enabled) the 2FA password. This script does
// that once and prints a session string; the archive worker only ever consumes
// that string, so your phone number and password never go near GitHub.
//
// Usage:
//   TG_API_ID=123456 TG_API_HASH=abcdef... node scripts/tg-login.js
//
// Then:
//   gh secret set TG_SESSION --body '<the printed string>'      (or paste in the UI)
//
// What the string is worth: anyone holding it is logged in as the account, with
// full access to every channel in it. Treat it exactly like a password. If it
// leaks, revoke it in Telegram: Settings > Privacy & Security > Active sessions
// > the mtcute entry > Revoke. A revoked session fails loudly (AUTH_KEY_*), it
// does not silently half-work.

const readline = require('readline');

function fail(message) {
  console.error(`\n${message}\n`);
  process.exit(1);
}

async function main() {
  let node;
  try {
    node = require('@mtcute/node');
  } catch {
    fail('Missing dependency. Run: npm i @mtcute/node @mtcute/tl');
  }

  const apiId = Number(process.env.TG_API_ID);
  const apiHash = String(process.env.TG_API_HASH || '').trim();
  if (!apiId || !apiHash) {
    fail(
      'TG_API_ID and TG_API_HASH are required.\n' +
      'Get them at https://my.telegram.org -> API development tools -> create an app.\n' +
      'Then: TG_API_ID=... TG_API_HASH=... node scripts/tg-login.js'
    );
  }

  // A dedicated account, not your personal one: this process will hold a session
  // forever and upload terabytes through it.
  console.log('Logging into the ARCHIVE account. If this is your personal account, stop now.\n');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = question => new Promise(resolve => rl.question(question, answer => resolve(answer.trim())));

  const tg = new node.TelegramClient({ apiId, apiHash });
  try {
    const self = await tg.start({
      phone: () => ask('Phone (international, e.g. +15551234567) > '),
      code: () => ask('Login code from Telegram > '),
      password: () => ask('2FA password (blank if none) > '),
    });
    const premium = Boolean(self.isPremium);

    console.log('\nLogged in.');
    console.log(`  account : ${self.displayName || self.id}`);
    console.log(`  premium : ${premium ? 'yes (4 GB per file)' : 'NO — files above 2000 MiB will be split'}`);
    if (!premium) {
      console.log('            Buy Premium on this account before the backfill, or every big video');
      console.log('            becomes two or three messages instead of one.');
    }

    const session = await tg.exportSession();
    console.log('\n--- TG_SESSION (store as a GitHub secret, never in the repo) ---');
    console.log(session);
    console.log('--- end ---');
    console.log('\nNext steps:');
    console.log('  1. gh secret set TG_SESSION --body \'<the string above>\'');
    console.log('  2. Keep a copy in your password manager — re-login needs a new SMS code.');
    console.log('  3. Do not log in with the same session from two machines at once:');
    console.log('     Telegram revokes the session when it sees that.');
  } finally {
    rl.close();
    await tg.close().catch(() => {});
  }
}

main().catch(error => fail(`login failed: ${error.message}`));

module.exports = { main };
