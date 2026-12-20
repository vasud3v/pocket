'use strict';

// HF_ACCOUNTS is an operator-facing env var: it must accept what people paste,
// and it must never fail silently.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const CONFIG_PATH = path.join(__dirname, '..', 'src', 'config.js');

function loadConfig(env) {
  const saved = {};
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key];
    process.env[key] = env[key];
  }
  delete require.cache[require.resolve(CONFIG_PATH)];
  const warn = console.warn;
  const warnings = [];
  console.warn = line => warnings.push(String(line));
  try {
    const mod = require(CONFIG_PATH);
    return { config: mod.config, warnings };
  } finally {
    console.warn = warn;
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    delete require.cache[require.resolve(CONFIG_PATH)];
  }
}

const STRICT = JSON.stringify([
  { id: 'pub', namespace: 'mew', bucket: 'mewpocket', accessKey: 'K', secret: 'S', visibility: 'public' },
  { id: 'priv', namespace: 'mewp', bucket: 'mewpocket', accessKey: 'K2', secret: 'S2', visibility: 'private' },
]);

test('strict JSON accounts are read as given, with no warning', () => {
  const { config, warnings } = loadConfig({ HF_ACCOUNTS: STRICT });
  assert.equal(config.large.enabled, true);
  assert.deepEqual(config.large.accounts.map(a => a.id), ['pub', 'priv']);
  assert.deepEqual(config.large.visibilityOptions, ['private', 'public']);
  assert.equal(config.routing.visibilitySelectable, true);
  assert.equal(warnings.length, 0);
});

test('the hand-written {key:value} form is repaired, with one warning', () => {
  // Exactly what was sitting in a real .env: unquoted keys and values.
  const loose = '[{id:pub,namespace:mew,accessKey:K,secret:S,visibility:public},'
    + '{id:priv,namespace:mewp,accessKey:K2,secret:S2,visibility:private}]';
  const { config, warnings } = loadConfig({ HF_ACCOUNTS: loose });
  assert.equal(config.large.enabled, true, 'the large path must not silently disable itself');
  assert.deepEqual(config.large.accounts.map(a => a.id), ['pub', 'priv']);
  assert.deepEqual(config.large.visibilityOptions, ['private', 'public']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /not strict JSON/);
});

test('unparseable accounts warn and leave the large path off', () => {
  const { config, warnings } = loadConfig({ HF_ACCOUNTS: 'this is not an account list' });
  assert.equal(config.large.enabled, false);
  assert.equal(config.maxUploadSize, config.maxFileSize, 'without a bucket the ceiling is the Discord one');
  assert.ok(warnings.some(line => /could not be parsed/.test(line)));
});

test('no accounts at all is not an error', () => {
  const { config, warnings } = loadConfig({ HF_ACCOUNTS: '', HF_NAMESPACE: '', HF_S3_ACCESS_KEY: '', HF_S3_SECRET: '' });
  assert.equal(config.large.enabled, false);
  assert.equal(warnings.length, 0);
});
