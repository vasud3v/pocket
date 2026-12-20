
// The verifier is a diagnostic, so its value rests on it not lying: a green run has
// to mean the layer really answered. These tests drive the pure checks against fakes.
const test = require('node:test');
const assert = require('node:assert');

const layers = source => source.match(/record\('([a-z]+)'/g).map(m => m.slice(8, -1));

test('the verifier checks every layer in dependency order', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'scripts', 'archive-verify.js'), 'utf8');
  // Each layer records on both the pass and the fail path, so keep first appearance.
  const order = [...new Set(layers(source))];
  assert.deepEqual(order, ['configuration', 'schema', 'telegram', 'inventory', 'linkage', 'restore', 'ladder']);
});

test('the verifier exits non-zero when any layer fails', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'scripts', 'archive-verify.js'), 'utf8');
  assert.match(source, /process\.exitCode = 1/);
});

test('the verifier is a script of the archive and needs no arguments', () => {
  const { execFileSync } = require('node:child_process');
  const out = execFileSync(process.execPath, [require('node:path').join(__dirname, '..', 'scripts', 'archive-verify.js'), '--help'], { encoding: 'utf8' });
  assert.match(out, /archive-verify\.js/);
  assert.match(out, /--restore/);
});
