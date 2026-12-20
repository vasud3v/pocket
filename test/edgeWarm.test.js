'use strict';

// Edge warm-up tests: the first viewer of a new upload must already hit the
// cache, and warming must never cost more than a bounded prefix.

const test = require('node:test');
const assert = require('node:assert/strict');
const edgeWarm = require('../src/edgeWarm');
const { mediaPaths, mediaVersion } = require('../src/mediaVersion');

const MB = 1024 * 1024;

function row(overrides = {}) {
  return {
    name: 'abc12.mp4',
    mime: 'video/mp4',
    size: 20 * MB,
    expires_at: null,
    preview_key: null,
    object_key: 'f/ab/cd/abc12.mp4',
    preview_status: null,
    preview_renditions: null,
    ...overrides,
  };
}

function withEnv(vars, fn) {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const key of Object.keys(vars)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

test('the warm URL is exactly what a player will request', async () => {
  await withEnv({ PUBLIC_BASE_URL: 'https://mew-pocket.de5.net/' }, () => {
    const urls = edgeWarm.warmUrls(row());
    assert.deepEqual(urls, [`https://mew-pocket.de5.net/files/abc12.mp4?stream=1&v=${mediaVersion(row())}`]);
  });
});

test('a laddered file also warms the smallest rendition (phones start there)', async () => {
  const ladder = row({ preview_renditions: JSON.stringify([{ height: 1080 }, { height: 720 }, { height: 360 }]) });
  await withEnv({ PUBLIC_BASE_URL: 'https://mew-pocket.de5.net' }, () => {
    const urls = edgeWarm.warmUrls(ladder);
    assert.equal(urls.length, 2);
    assert.match(urls[1], /\?stream=1&v=[0-9a-f]{8}&q=360$/);
  });
});

test('the warm URL follows the servable variant, not the upload key', async () => {
  const before = row();
  const after = row({ preview_key: 'f/ab/cd/abc12.preview.mp4', preview_status: 'ready' });
  assert.notEqual(mediaVersion(before), mediaVersion(after));
  await withEnv({ PUBLIC_BASE_URL: 'https://x.test' }, () => {
    assert.ok(edgeWarm.warmUrls(after)[0].includes(mediaVersion(after)));
  });
});

test('files not worth warming are skipped', async () => {
  await withEnv({ PUBLIC_BASE_URL: 'https://x.test' }, () => {
    // Tiny file: nothing to pre-fill.
    assert.deepEqual(edgeWarm.warmUrls(row({ size: 128 * 1024 })), []);
    // Non-media.
    assert.deepEqual(edgeWarm.warmUrls(row({ mime: 'application/zip' })), []);
    // Expires within the warm window.
    assert.deepEqual(edgeWarm.warmUrls(row({ expires_at: Date.now() + 60_000 })), []);
    // Expires later: warmed.
    assert.equal(edgeWarm.warmUrls(row({ expires_at: Date.now() + 6 * 60 * 60 * 1000 })).length, 1);
    // No public base URL: nothing to warm through.
    delete process.env.PUBLIC_BASE_URL;
    assert.deepEqual(edgeWarm.warmUrls(row()), []);
  });
});

test('EDGE_WARM=off disables warming entirely', async () => {
  await withEnv({ EDGE_WARM: 'off' }, async () => {
    assert.equal(edgeWarm.enabled(), false);
    const warmed = await edgeWarm.warmByName('abc12.mp4', async () => row());
    assert.equal(warmed, 0);
  });
});

test('a synchronous row loader still warms (the SQLite adapter is sync)', async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), range: init.headers.range });
    return new Response(Buffer.alloc(1024), { status: 206 });
  };
  try {
    await withEnv({ PUBLIC_BASE_URL: 'https://x.test' }, async () => {
      // Exactly what src/api.js passes: db.getFile() returns a plain row here,
      // not a promise. The first implementation called .catch() on it and every
      // warm-up silently disappeared.
      const warmed = await edgeWarm.warmByName('abc12.mp4', () => row());
      assert.equal(warmed, 1);
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(seen.length, 1);
  assert.match(seen[0].url, /\?stream=1&v=[0-9a-f]{8}$/);
});

test('a throwing row loader is contained', async () => {
  await withEnv({ PUBLIC_BASE_URL: 'https://x.test' }, async () => {
    const warn = console.warn;
    const lines = [];
    console.warn = line => lines.push(String(line));
    try {
      const warmed = await edgeWarm.warmByName('abc12.mp4', () => { throw new Error('db down'); });
      assert.equal(warmed, 0);
    } finally {
      console.warn = warn;
    }
    assert.ok(lines.some(line => line.includes('row lookup failed')), 'the failure is visible in the log');
  });
});

test('warming reads a bounded prefix and then stops', async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const payload = Buffer.alloc(8 * MB, 7);
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), range: init.headers.range });
    let offset = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (offset >= payload.length) { controller.close(); return; }
        controller.enqueue(payload.subarray(offset, offset + 64 * 1024));
        offset += 64 * 1024;
      },
      cancel() { /* the warmer cancels early; nothing to clean up */ },
    });
    return new Response(stream, { status: 206, headers: { 'content-type': 'video/mp4' } });
  };
  try {
    await withEnv({ EDGE_WARM_BYTES: String(2 * MB) }, async () => {
      const ok = await edgeWarm.warmOne('https://x.test/files/a.mp4?stream=1', 2 * MB);
      assert.equal(ok, true);
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].range, `bytes=0-${2 * MB - 1}`);
});

test('a warm failure is silent, never thrown at the upload path', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('tunnel down'); };
  try {
    await withEnv({ PUBLIC_BASE_URL: 'https://x.test' }, async () => {
      assert.equal(await edgeWarm.warmOne('https://x.test/files/a.mp4?stream=1', MB), false);
      const warmed = await edgeWarm.warmByName('abc12.mp4', async () => row());
      assert.equal(warmed, 0);
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a non-206 answer is not treated as warmed', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('nope', { status: 404 });
  try {
    assert.equal(await edgeWarm.warmOne('https://x.test/files/gone.mp4', MB), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('mediaPaths stays versioned and encoded', () => {
  const paths = mediaPaths({ name: 'a b.mp4', size: 10, object_key: 'k' });
  assert.equal(paths.length, 1);
  assert.match(paths[0], /^\/files\/a%20b\.mp4\?stream=1&v=[0-9a-f]{8}$/);
});

test('the warm queue is bounded, so a thousand-file burst cannot pile up', () => {
  assert.equal(edgeWarm.canQueue(0, 32), true);
  assert.equal(edgeWarm.canQueue(31, 32), true);
  assert.equal(edgeWarm.canQueue(32, 32), false);
  assert.equal(edgeWarm.canQueue(999, 32), false);
  const saved = process.env.EDGE_WARM_QUEUE_MAX;
  try {
    process.env.EDGE_WARM_QUEUE_MAX = '4';
    assert.equal(edgeWarm.queueMax(), 4);
    delete process.env.EDGE_WARM_QUEUE_MAX;
    assert.equal(edgeWarm.queueMax(), 32);
  } finally {
    if (saved === undefined) delete process.env.EDGE_WARM_QUEUE_MAX;
    else process.env.EDGE_WARM_QUEUE_MAX = saved;
  }
});

test('the stats endpoint exposes queue depth for capacity checks', () => {
  const stats = edgeWarm.stats();
  assert.equal(typeof stats.queued, 'number');
  assert.equal(typeof stats.active, 'number');
  assert.equal(typeof stats.dropped, 'number');
  assert.ok(stats.max > 0);
});
