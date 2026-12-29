'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

function freshEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mewpocket-vault-store-'));
  process.env.DATA_DIR = dir;
  process.env.DISCORD_TRANSPORT = 'mock';
  process.env.SUPABASE_URL = '';
  process.env.SUPABASE_SERVICE_ROLE_KEY = '';
  delete require.cache[require.resolve('../src/config')];
  delete require.cache[require.resolve('../src/db')];
  delete require.cache[require.resolve('../src/dbAdapter')];
  require('../bootstrap');
  return { dir, db: require('../src/db') };
}

test('fresh SQLite DB has vault tables and files visibility columns', () => {
  const { db } = freshEnv();
  const d = db.getDb();
  const tables = new Set(d.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
  for (const t of ['vault_items', 'vault_transfers', 'vault_transfer_files', 'vault_usage', 'vault_events', 'vault_plans', 'vault_memberships']) {
    assert.ok(tables.has(t), `missing table ${t}`);
  }
  const cols = new Set(d.prepare('PRAGMA table_info(files)').all().map(r => r.name));
  for (const c of ['visibility', 'vault_item_id', 'deleted_at']) assert.ok(cols.has(c), `missing files.${c}`);
  const plans = d.prepare('SELECT code FROM vault_plans ORDER BY code').all().map(r => r.code);
  assert.deepEqual(plans, ['free', 'plus', 'unlimited']);
  db.closeDb();
});

test('items are owner-scoped and soft delete hides them from normal lookups', async () => {
  const { db } = freshEnv();
  const store = require('../src/vault/store');
  db.createUser('alice', 'alice@example.com', 'x', 'owner-a');
  db.createUser('bob', 'bob@example.com', 'x', 'owner-b');

  const itemA = await store.createItem({ owner: 'owner-a', url: 'https://example.com/a.mp4' });
  const itemB = await store.createItem({ owner: 'owner-b', url: 'https://example.com/b.mp4' });
  assert.ok(itemA.id);
  assert.equal(itemA.title, 'a.mp4');
  assert.equal((await store.getItem(itemA.id, 'owner-a')).id, itemA.id);
  assert.equal(await store.getItem(itemA.id, 'owner-b'), null);
  assert.equal(await store.getItem(itemB.id, 'owner-a'), null);

  const listA = await store.listItems('owner-a');
  assert.deepEqual(listA.map(row => row.id), [itemA.id]);
  const listB = await store.listItems('owner-b');
  assert.deepEqual(listB.map(row => row.id), [itemB.id]);

  assert.equal(await store.softDeleteItem(itemA.id, 'owner-b'), false);
  assert.equal(await store.softDeleteItem(itemA.id, 'owner-a'), true);
  assert.equal(await store.getItem(itemA.id, 'owner-a'), null);
  assert.equal((await store.getItemForTrash(itemA.id, 'owner-a')).id, itemA.id);
  assert.equal(await store.getItemForTrash(itemA.id, 'owner-b'), null);
  assert.deepEqual(await store.listItems('owner-a'), []);
  assert.deepEqual((await store.listItems('owner-a', { trashed: true })).map(row => row.id), [itemA.id]);
  db.closeDb();
});
