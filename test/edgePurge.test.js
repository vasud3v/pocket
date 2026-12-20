'use strict';

// Edge purge tests: a deleted file must stop streaming from the CDN now, not
// when its year-long TTL happens to expire.

const test = require('node:test');
const assert = require('node:assert/strict');

const edgePurge = require('../src/edgePurge');

function withEnv(vars, fn) {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of Object.keys(vars)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    });
}

test('purge URLs cover the bare path, the stream URL and every rendition', async () => {
  await withEnv({ PUBLIC_BASE_URL: 'https://mew-pocket.de5.net/' }, () => {
    const urls = edgePurge.mediaUrls('abc12.mp4', [1080, 720, 360]);
    assert.deepEqual(urls, [
      'https://mew-pocket.de5.net/files/abc12.mp4',
      'https://mew-pocket.de5.net/files/abc12.mp4?stream=1',
      'https://mew-pocket.de5.net/files/abc12.mp4?stream=1&q=1080',
      'https://mew-pocket.de5.net/files/abc12.mp4?stream=1&q=720',
      'https://mew-pocket.de5.net/files/abc12.mp4?stream=1&q=360',
    ]);
  });
});

test('without a zone/token the purge is a no-op, never an error', async () => {
  await withEnv({ CLOUDFLARE_ZONE_ID: undefined, CLOUDFLARE_CACHE_PURGE_TOKEN: undefined, CLOUDFLARE_FIREWALL_TOKEN: undefined }, async () => {
    assert.equal(edgePurge.configured(), false);
    assert.equal(await edgePurge.purgeFile('abc12.mp4', {}), false);
  });
});

test('a configured purge calls the Cloudflare API with the rendition ladder', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ success: true, result: { id: 'zone' } }), { status: 200 });
  };
  try {
    await withEnv({
      CLOUDFLARE_ZONE_ID: 'zone123',
      CLOUDFLARE_CACHE_PURGE_TOKEN: 'purge-token',
      PUBLIC_BASE_URL: 'https://mew-pocket.de5.net',
    }, async () => {
      const ok = await edgePurge.purgeFile('row1.mp4', { preview_renditions: JSON.stringify([{ height: 720 }]) });
      assert.equal(ok, true);
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /zones\/zone123\/purge_cache$/);
  assert.deepEqual(calls[0].body.files, [
    'https://mew-pocket.de5.net/files/row1.mp4',
    'https://mew-pocket.de5.net/files/row1.mp4?stream=1',
    'https://mew-pocket.de5.net/files/row1.mp4?stream=1&q=720',
  ]);
});

test('a failed purge is reported, not thrown, so the delete still succeeds', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('nope', { status: 403 });
  const warn = console.warn;
  console.warn = () => {};
  let result;
  try {
    await withEnv({
      CLOUDFLARE_ZONE_ID: 'zone123',
      CLOUDFLARE_CACHE_PURGE_TOKEN: 'purge-token',
      PUBLIC_BASE_URL: 'https://mew-pocket.de5.net',
    }, async () => {
      result = await edgePurge.purgeFile('row2.mp4', {});
    });
  } finally {
    globalThis.fetch = realFetch;
    console.warn = warn;
  }
  assert.equal(result, false);
});

test('a malformed rendition ladder does not stop the purge', async () => {
  const realFetch = globalThis.fetch;
  let body = null;
  globalThis.fetch = async (url, init) => {
    body = JSON.parse(init.body);
    return new Response('{"success":true}', { status: 200 });
  };
  try {
    await withEnv({
      CLOUDFLARE_ZONE_ID: 'zone123',
      CLOUDFLARE_CACHE_PURGE_TOKEN: 'purge-token',
      PUBLIC_BASE_URL: 'https://mew-pocket.de5.net',
    }, async () => {
      await edgePurge.purgeFile('row3.mp4', { preview_renditions: 'not json' });
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(body.files, [
    'https://mew-pocket.de5.net/files/row3.mp4',
    'https://mew-pocket.de5.net/files/row3.mp4?stream=1',
  ]);
});
