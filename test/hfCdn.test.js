require('../bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('an error on /files/ is never pinned at the edge', () => {
  const head = server.slice(server.indexOf('async function serveFile'), server.indexOf('async function serveFile') + 600);
  assert.match(head, /Cache-Control', 'no-store'/);
});

test('a stable bucket redirect is cacheable, a signed one is not', () => {
  const block = server.slice(server.indexOf("if (row && row.storage === 'hf')"), server.indexOf("if (config.fileDelivery === 'redirect')"));
  assert.match(block, /public, max-age=\$\{Math\.min\(60, redirectTtl\)\}/, 'stable target gets a short edge TTL');
  assert.match(block, /'private, no-store'/, 'signed target stays private');
});

test('the watch page preconnects to the bucket host only for bucket files', () => {
  assert.match(server, /row\.storage === 'hf' \? `<link rel="preconnect" href="https:\/\/huggingface\.co" crossorigin>/);
});

test('the player steps down a rendition when it stalls, and never steps up', () => {
  assert.match(server, /addEventListener\('waiting'/);
  assert.match(server, /function stepDown\(\)/);
  // Step-down ladder is built from the H.264 sources: a stalled connection gets
  // the copy every device plays, not a codec swap.
  assert.match(server, /var ladder=h264\.map/);
});
