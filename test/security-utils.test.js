const test = require('node:test');
const assert = require('node:assert/strict');
const util = require('../src/util');

test('safeEqual accepts only exact non-empty string matches', () => {
  assert.equal(util.safeEqual('correct-horse-battery-staple', 'correct-horse-battery-staple'), true);
  assert.equal(util.safeEqual('correct-horse-battery-staple', 'correct-horse-battery-stapl'), false);
  assert.equal(util.safeEqual('', ''), false);
  assert.equal(util.safeEqual(undefined, 'secret'), false);
  assert.equal(util.safeEqual({ toString: () => 'secret' }, 'secret'), false);
});

test('active content MIME detection covers HTML, SVG, XML and PDF', () => {
  for (const mime of ['text/html', 'application/xhtml+xml', 'image/svg+xml', 'text/xml', 'application/xml', 'application/pdf']) {
    assert.equal(util.isActiveContentMime(mime), true, mime);
  }
  for (const mime of ['text/plain', 'image/png', 'video/mp4', 'audio/mpeg']) {
    assert.equal(util.isActiveContentMime(mime), false, mime);
  }
});
