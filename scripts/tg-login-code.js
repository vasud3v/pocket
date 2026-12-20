'use strict';

// MTProto login that does not need a human at the keyboard for more than the
// code itself.
//
// Telegram sends the login code to the account's Telegram app, so no script can
// read it. Instead of an interactive prompt (which cannot be driven by an agent),
// this process *waits for a file*: write the code into `.tg-code` and the login
// completes. The same trick covers the 2FA password.
//
// Run it in the background and watch the log; each step announces itself.
//
// Usage:
//   TG_API_ID=... TG_API_HASH=... TG_PHONE=+1555... node scripts/tg-login-code.js
//   TG_API_ID=... TG_API_HASH=... node scripts/tg-login-code.js --qr   (no phone number needed)
//
// --qr renders the login QR to .tg-qr.png every time Telegram rotates it: scan it
// from the target account's Telegram app (Settings > Devices > Link Desktop
// Device). The token is a one-time login credential, so the PNG must never be
// committed or shared.
//
// Optional env:
//   TG_STATE_FILE  (default .tg-login.json)   phone + api_id cached between runs
//   TG_CODE_FILE   (default .tg-code)         write the login code here
//   TG_PASS_FILE   (default .tg-password)     2FA password, only if asked
//   TG_SESSION_OUT (default .tg-session)      where the session string is written
//
// The session string is written to a file with 0600 and printed only as a
// fingerprint. It is the account: anything that has it is logged in as you.

const fs = require('fs');
const path = require('path');

const STATE_FILE = path.resolve(process.env.TG_STATE_FILE || '.tg-login.json');
const CODE_FILE = path.resolve(process.env.TG_CODE_FILE || '.tg-code');
const PASS_FILE = path.resolve(process.env.TG_PASS_FILE || '.tg-password');
const SESSION_OUT = path.resolve(process.env.TG_SESSION_OUT || '.tg-session');
const QR_PNG = path.resolve(process.env.TG_QR_PNG || '.tg-qr.png');
const QR_URL = path.resolve(process.env.TG_QR_URL || '.tg-qr-url.txt');
const WAIT_TIMEOUT_MS = 20 * 60 * 1000;
const POLL_MS = 400;

const log = message => console.log(`[login] ${message}`);

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}

function writeState(patch) {
  const next = { ...readState(), ...patch };
  fs.writeFileSync(STATE_FILE, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

// Poll for a file the human (or their agent) drops. The file is consumed and
// deleted, so a stale code can never be replayed on the next attempt.
async function waitForFile(file, label, { secret = false } = {}) {
  log(`waiting for ${label} — write it into ${path.basename(file)}`);
  const started = Date.now();
  for (;;) {
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf8').trim();
      try { fs.unlinkSync(file); } catch { /* best-effort */ }
      if (raw) {
        log(`${label} received (${secret ? `${raw.length} chars, not logged` : raw})`);
        return raw;
      }
    }
    if (Date.now() - started > WAIT_TIMEOUT_MS) {
      throw new Error(`timed out waiting for ${label} (${WAIT_TIMEOUT_MS / 60000} min)`);
    }
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
}

async function main() {
  let mtcute;
  try {
    mtcute = require('@mtcute/node');
  } catch {
    throw new Error('missing dependency: npm i @mtcute/node @mtcute/tl');
  }

  const useQr = process.argv.includes('--qr');
  const state = readState();
  const apiId = Number(process.env.TG_API_ID || state.apiId);
  const apiHash = String(process.env.TG_API_HASH || state.apiHash || '').trim();
  const phone = String(process.env.TG_PHONE || state.phone || '').trim();
  if (!apiId || !apiHash) throw new Error('TG_API_ID and TG_API_HASH are required (from my.telegram.org)');
  if (!phone && !useQr) throw new Error('TG_PHONE is required (international format) unless --qr is used');
  writeState({ apiId, apiHash, phone: phone || null, startedAt: Date.now() });

  // QR rotation: Telegram invalidates the token every ~30 s and mtcute calls the
  // handler with the new URL. Each render overwrites the same two files so the
  // operator (or the agent driving the browser) only ever looks at one place.
  let qrCode = null;
  if (useQr) {
    try { qrCode = require('qrcode'); } catch { throw new Error('missing dependency: npm i qrcode'); }
  }
  const renderQr = async (url, expires) => {
    try {
      await qrCode.toFile(QR_PNG, url, { margin: 1, width: 512, errorCorrectionLevel: 'M' });
      fs.writeFileSync(QR_URL, url);
      log(`QR updated (${expires instanceof Date ? expires.toISOString().slice(11, 19) : '?'} UTC) -> ${path.basename(QR_PNG)}`);
    } catch (error) {
      log(`QR render failed: ${error.message}`);
    }
  };

  if (fs.existsSync(SESSION_OUT)) {
    log(`${path.basename(SESSION_OUT)} already exists; refusing to overwrite a working session.`);
    log('delete it (and revoke the old session in Telegram) if you really want a new login.');
    return;
  }

  const tg = new mtcute.TelegramClient({ apiId, apiHash });
  let loggedIn = false;
  try {
    log(useQr ? 'starting QR login — scan the QR from the target account' : `logging in as ${phone}`);
    const self = await tg.start({
      // In QR mode there is no phone number at all: the token in the QR carries
      // the request and the phone approves it. 2FA is still asked via the file if
      // the account has it enabled.
      ...(useQr ? {} : {
        phone: () => phone,
        // Telegram sends the code to the app, not by SMS, on most accounts.
        code: () => waitForFile(CODE_FILE, 'login code'),
      }),
      ...(useQr ? { qrCodeHandler: (url, expires) => { void renderQr(url, expires); } } : {}),
      password: () => waitForFile(PASS_FILE, '2FA password', { secret: true }),
    });
    loggedIn = true;

    const session = await tg.exportSession();
    fs.writeFileSync(SESSION_OUT, `${session}\n`, { mode: 0o600 });
    try { fs.chmodSync(SESSION_OUT, 0o600); } catch { /* Windows may ignore */ }

    const premium = Boolean(self.isPremium);
    log('logged in');
    console.log(`  account : ${self.displayName || self.id}`);
    console.log(`  user id : ${self.id}`);
    console.log(`  premium : ${premium ? 'yes (4 GB per file)' : 'NO — buy Premium before the backfill, or every file over 2000 MiB splits'}`);
    // Never print the session itself: transcripts are not a secret store.
    console.log(`  session : written to ${path.basename(SESSION_OUT)} (${session.length} chars, fingerprint ${session.slice(0, 8)}…)`);
    console.log('');
    console.log('Next (no secret is printed by either command):');
    console.log('  gh secret set TG_SESSION < .tg-session');
    console.log('  node scripts/archive-canary.js');
  } finally {
    if (typeof tg.destroy === 'function') await tg.destroy().catch(() => {});
    else if (typeof tg.close === 'function') await tg.close().catch(() => {});
    if (!loggedIn) {
      console.log('[login] did not complete. The code is valid for a few minutes;');
      console.log('[login] re-run this script to request a fresh one.');
    }
  }
}

main().catch(error => {
  const { classifyError } = require('../src/archive/flood');
  const verdict = classifyError(error);
  console.error(`[login] failed (${verdict.kind}): ${error.message}`);
  if (verdict.kind === 'flood') console.error(`[login] Telegram asked to wait ${verdict.seconds}s; re-run after that.`);
  process.exitCode = 1;
});
