'use strict';

// Preflight: are the archive tables actually there?
//
// The Supabase host applies infra/supabase/schema.sql at boot, so a fresh archive
// session can start against a database whose schema predates the archive. That is
// not a bug, it is a timing fact, and a raw PGRST205 is a bad way to learn it.
//
// Exit codes: 0 = ready, 1 = missing tables (with the exact fix printed).

const TABLES = ['archive_blobs', 'archive_sources', 'archive_parts', 'archive_renditions', 'archive_cursors'];

async function main() {
  const db = require('../src/dbAdapter');
  const missing = [];

  for (const table of TABLES) {
    try {
      // A zero-row select: proves the table exists and is readable with this key.
      if (db.backend === 'sqlite') {
        db.getDb().prepare(`SELECT 1 FROM ${table} LIMIT 1`).get();
      } else {
        await db.rawSelect(table, 'select=*&limit=1');
      }
    } catch (error) {
      const message = String(error && error.message ? error.message : error);
      // A missing table is the only expected failure; anything else is a real error
      // and should not be reported as "run the schema".
      if (/PGRST205|does not exist|no such table/i.test(message)) missing.push(table);
      else throw error;
    }
  }

  if (!missing.length) {
    console.log(`archive schema ready on ${db.backend} (${TABLES.length} tables)`);
    return;
  }

  console.error(`archive schema is missing on ${db.backend}: ${missing.join(', ')}`);
  console.error('');
  console.error('The Supabase host applies infra/supabase/schema.sql on every boot, and');
  console.error('that file now creates these tables. So either:');
  console.error('  * wait for the next Supabase host session (it rolls over roughly every 6 h), or');
  console.error('  * dispatch the supabase leg: gh workflow run catbox-fleet.yml -f legs='[{"grp":"supabase",...}]'');
  console.error('    to apply it now (~3-4 min of metadata downtime, the usual rollover).');
  process.exitCode = 1;
}

main().catch(error => {
  console.error(`preflight failed: ${error.message}`);
  process.exitCode = 1;
});
