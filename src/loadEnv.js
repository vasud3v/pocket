'use strict';

// Load a local .env file (KEY=value lines) into process.env without overriding
// variables the process already has. Only the long-running entry points call
// this (server.js, worker.js): tests and scripts keep whatever environment they
// were started with, so a local .env cannot silently switch them onto Supabase.

const fs = require('fs');
const path = require('path');

function load(file = path.join(__dirname, '..', '.env')) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return false; }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
  return true;
}

module.exports = { load };
