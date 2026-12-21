
'use strict';

// The range math is what a video player's seeking depends on; these tests pin it
// without touching Telegram.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { PassThrough, Readable, Transform } = require('stream');
const {
  parseRange,
  planPart,
  planStream,
  dropBytes,
  serveFromArchive,
  parseFloodWaitSeconds,
  isFileReferenceExpired,
  clearFloodWait,
  getFloodWaitRemainingSeconds,
  getActiveStreamCount,
  hasArchiveCredentials,
  getArchivePoolSnapshot,
  TG_ALIGN,
} = require('../src/archive/telegramSource');
const { parseBotTokens, createBotPoolDriver } = require('../src/archive/tg');

function mockReq({ method = 'GET', headers = {} } = {}) {
  return { method, headers };
}

function mockRes() {
  const headers = {};
  const chunks = [];
  const res = new PassThrough();
  res.headers = headers;
  res.statusCode = 200;
  res.headersSent = false;
  res.setHeader = (k, v) => { headers[k.toLowerCase()] = String(v); };
  res.getHeader = k => headers[k.toLowerCase()];
  res.status = code => { res.statusCode = code; return res; };
  res.type = ct => { res.setHeader('content-type', ct); return res; };
  res.send = body => {
    res.headersSent = true;
    if (body !== undefined) chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    res.end();
    return res;
  };
  const origWrite = res.write.bind(res);
  res.write = (chunk, encoding, cb) => {
    res.headersSent = true;
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return origWrite(chunk, encoding, cb);
  };
  res.body = () => Buffer.concat(chunks);
  return res;
}

function collect(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

test('range parsing covers the forms players actually send', () => {
  assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=500-', 1000), { start: 500, end: 999 });
  assert.deepEqual(parseRange('bytes=-200', 1000), { start: 800, end: 999 });
  assert.deepEqual(parseRange('bytes=0-', 1000), { start: 0, end: 999 }, 'an open-ended range is still a range request (206)');
  assert.deepEqual(parseRange('bytes=999-', 1000), { start: 999, end: 999 }, 'the last byte is a valid range');
  assert.deepEqual(parseRange('bytes=1000-', 1000), { invalid: true }, 'past the end is 416');
  assert.deepEqual(parseRange('bytes=900-1000', 1000), { start: 900, end: 999 }, 'an end past the size is clamped, not rejected');
  assert.deepEqual(parseRange('bytes=abc', 1000), { invalid: true });
  assert.equal(parseRange(null, 1000), null);
});

test('part download plans are 4 KiB aligned and drop only the padding', () => {
  // A part starting at file position 0, range starting at 6000:
  const plan = planPart({ partStart: 0, partSize: 1_000_000, fileStart: 6000, fileEnd: 9999 });
  assert.equal(plan.offset % TG_ALIGN, 0, 'offset must be protocol-aligned');
  assert.equal(plan.offset + plan.skip, 6000, 'skip plus offset lands exactly on the range start');
  assert.equal(plan.offset + plan.limit - 1, 9999, 'offset plus limit covers the range end inclusively');
  // A range starting before this part: no skip at all.
  const head = planPart({ partStart: 4096, partSize: 8192, fileStart: 0, fileEnd: 9999 });
  assert.equal(head.skip, 0);
  assert.equal(head.offset, 0);
  // A part outside the range is excluded.
  assert.equal(planPart({ partStart: 0, partSize: 100, fileStart: 500, fileEnd: 999 }), null);
});

test('multi-part tiling picks the overlapping parts in order', () => {
  const parts = [
    { part_no: 1, size: 1000 },
    { part_no: 2, size: 1000 },
    { part_no: 3, size: 1000 },
  ];
  const steps = planStream(parts, { start: 900, end: 2100 });
  assert.deepEqual(steps.map(step => step.part.part_no), [1, 2, 3]);
  assert.equal(steps[0].plan.skip, 900);
  assert.equal(steps[2].plan.limit, 101, 'the last part contributes only up to the range end');
  assert.equal(planStream(parts, { start: 3000, end: 3100 }).length, 0);
});

test('dropBytes removes exactly the aligned padding', async () => {
  const stream = Transform.from([
    Buffer.from([1, 2, 3, 4, 5]),
    Buffer.from([6, 7, 8]),
  ]);
  const out = await collect(stream.pipe(dropBytes(2)));
  assert.deepEqual([...out], [3, 4, 5, 6, 7, 8]);
  const none = await collect(Transform.from([Buffer.from('ab')]).pipe(dropBytes(0)));
  assert.equal(none.toString(), 'ab');
});

test('parseFloodWaitSeconds and isFileReferenceExpired recognise MTProto errors', () => {
  assert.equal(parseFloodWaitSeconds(new Error('420 FLOOD_WAIT_15')), 15);
  assert.equal(parseFloodWaitSeconds(new Error('420 FLOOD_PREMIUM_WAIT_7')), 7);
  assert.equal(parseFloodWaitSeconds({ seconds: 12 }), 12);
  assert.equal(parseFloodWaitSeconds(new Error('unrelated')), 0);
  assert.equal(isFileReferenceExpired(new Error('400 FILE_REFERENCE_EXPIRED')), true);
  assert.equal(isFileReferenceExpired(new Error('FILE_REFERENCE_INVALID')), true);
  assert.equal(isFileReferenceExpired(new Error('timeout')), false);
});

test('serveFromArchive sets archive/cache/download headers and streams range 206', async () => {
  clearFloodWait();
  const payload = Buffer.from('0123456789abcdef');
  const db = {
    archivePartsFor: async () => [{ part_no: 1, channel_id: '123', message_id: 9, access_hash: '1', size: payload.length }],
  };
  const driver = {
    downloadNodeStream: async ({ offset, limit }) => Readable.from([payload.subarray(offset, offset + limit)]),
  };
  const req = mockReq({ headers: { range: 'bytes=4-9' } });
  const res = mockRes();
  await serveFromArchive({
    db,
    driver,
    req,
    res,
    row: { mime: 'video/mp4', size: payload.length },
    blob: { blob_id: 'abc', size: payload.length },
    mime: 'video/mp4',
    cacheControl: 'public, max-age=31536000, immutable',
    contentDisposition: 'attachment; filename="clip.mp4"',
    varyAccept: false,
  });
  assert.equal(res.statusCode, 206);
  assert.equal(res.getHeader('x-archive'), '1');
  assert.equal(res.getHeader('x-content-type-options'), 'nosniff');
  assert.equal(res.getHeader('content-range'), 'bytes 4-9/16');
  assert.equal(res.getHeader('content-length'), '6');
  assert.equal(res.getHeader('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(res.getHeader('content-disposition'), 'attachment; filename="clip.mp4"');
  assert.equal(res.getHeader('vary'), undefined);
  assert.equal(res.body().toString(), '456789');
  assert.equal(getActiveStreamCount(), 0);
});

test('serveFromArchive retries once on FILE_REFERENCE_EXPIRED', async () => {
  clearFloodWait();
  let calls = 0;
  const db = {
    archivePartsFor: async () => [{ part_no: 1, channel_id: '123', message_id: 9, access_hash: '1', size: 5 }],
  };
  const driver = {
    downloadNodeStream: async () => {
      calls += 1;
      if (calls === 1) throw new Error('400 FILE_REFERENCE_EXPIRED');
      return Readable.from([Buffer.from('hello')]);
    },
  };
  const req = mockReq();
  const res = mockRes();
  await serveFromArchive({
    db,
    driver,
    req,
    res,
    row: { mime: 'text/plain', size: 5 },
    blob: { blob_id: 'abc', size: 5 },
  });
  assert.equal(calls, 2);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body().toString(), 'hello');
});

test('serveFromArchive trips global FLOOD_WAIT circuit breaker and returns 503 Retry-After', async () => {
  clearFloodWait();
  let calls = 0;
  const db = {
    archivePartsFor: async () => [{ part_no: 1, channel_id: '123', message_id: 9, access_hash: '1', size: 5 }],
  };
  const driver = {
    downloadNodeStream: async () => {
      calls += 1;
      throw new Error('420 FLOOD_WAIT_10');
    },
  };

  const res1 = mockRes();
  await serveFromArchive({ db, driver, req: mockReq(), res: res1, row: { size: 5 }, blob: { blob_id: 'a', size: 5 } });
  assert.equal(res1.statusCode, 503);
  assert.equal(Number(res1.getHeader('retry-after')) >= 10, true);
  assert.equal(getFloodWaitRemainingSeconds() >= 10, true);
  assert.equal(calls, 1);

  // Second request is short-circuited before touching Telegram.
  const res2 = mockRes();
  await serveFromArchive({ db, driver, req: mockReq(), res: res2, row: { size: 5 }, blob: { blob_id: 'a', size: 5 } });
  assert.equal(res2.statusCode, 503);
  assert.equal(calls, 1);
  assert.equal(getActiveStreamCount(), 0);
  clearFloodWait();
});

test('serveFromArchive enforces concurrency cap and cleans up on client disconnect', async () => {
  clearFloodWait();
  let destroyCount = 0;
  let releasePart;
  const firstStarted = new Promise(resolve => { releasePart = resolve; });
  const db = {
    archivePartsFor: async () => [{ part_no: 1, channel_id: '123', message_id: 9, access_hash: '1', size: 100 }],
  };
  const slowStream = new PassThrough();
  const origDestroy = slowStream.destroy.bind(slowStream);
  slowStream.destroy = err => {
    destroyCount += 1;
    return origDestroy(err);
  };
  const driver = {
    downloadNodeStream: async () => {
      releasePart();
      return slowStream;
    },
  };

  const res1 = mockRes();
  const p1 = serveFromArchive({
    db,
    driver,
    req: mockReq(),
    res: res1,
    row: { size: 100 },
    blob: { blob_id: 'a', size: 100 },
    maxStreams: 1,
  });
  await firstStarted;
  assert.equal(getActiveStreamCount(), 1);

  const res2 = mockRes();
  await serveFromArchive({
    db,
    driver,
    req: mockReq(),
    res: res2,
    row: { size: 100 },
    blob: { blob_id: 'a', size: 100 },
    maxStreams: 1,
  });
  assert.equal(res2.statusCode, 503);
  assert.equal(res2.getHeader('retry-after'), '3');

  // Client disconnects from first stream -> destroys Telegram stream and releases slot.
  res1.emit('close');
  await p1.catch(() => {});
  assert.equal(destroyCount >= 1, true);
  assert.equal(getActiveStreamCount(), 0);
});

test('hasArchiveCredentials accepts TG_BOT_TOKENS or TG_SESSION', () => {
  assert.equal(hasArchiveCredentials({ TG_API_ID: '1', TG_API_HASH: 'h', TG_BOT_TOKENS: '123:abc' }), true);
  assert.equal(hasArchiveCredentials({ TG_API_ID: '1', TG_API_HASH: 'h', TG_SESSION: 'sess' }), true);
  assert.equal(hasArchiveCredentials({ TG_API_ID: '1', TG_API_HASH: 'h' }), false);
});

test('parseBotTokens parses comma/newline/space separated tokens and filters noise', () => {
  const tok1 = '111111:AAAAAAAAAAAAAAAAAAAAAA';
  const tok2 = '222222:BBBBBBBBBBBBBBBBBBBBBB';
  assert.deepEqual(parseBotTokens(` ${tok1},\n${tok2}  not-a-token `), [tok1, tok2]);
  assert.deepEqual(parseBotTokens(''), []);
});

test('createBotPoolDriver round-robins and rotates past FLOOD_WAIT and dead tokens', async () => {
  const tok1 = '111111:AAAAAAAAAAAAAAAAAAAAAA';
  const tok2 = '222222:BBBBBBBBBBBBBBBBBBBBBB';
  const tok3 = '333333:CCCCCCCCCCCCCCCCCCCCCC';
  const calls = [];
  const pool = await createBotPoolDriver({
    apiId: 1,
    apiHash: 'hash',
    botTokens: [tok1, tok2, tok3],
    logger: { warn: () => {} },
    driverFactory: async ({ botToken }) => {
      const id = botToken.split(':')[0];
      return {
        self: async () => ({ id, displayName: `bot-${id}`, premium: true }),
        downloadNodeStream: async () => {
          calls.push(id);
          if (id === '111111') throw new Error('420 FLOOD_WAIT_30');
          if (id === '222222') throw new Error('401 TOKEN_INVALID');
          return Readable.from([Buffer.from(`from-${id}`)]);
        },
        close: async () => {},
      };
    },
  });
  assert.equal(pool.isPool, true);
  assert.equal(pool.poolSize, 3);
  const me = await pool.self();
  assert.equal(me.premium, false, 'bots are always free tier (2 GB max per part)');

  // self() used bot 1 (111111) and advanced round-robin cursor to bot 2 (222222).
  // Bot 2 is dead -> rotates to bot 3 (333333) which succeeds.
  const stream = await pool.downloadNodeStream({ channel: { id: '1' }, messageId: 1 });
  const data = await collect(stream);
  assert.equal(data.toString(), 'from-333333');
  assert.deepEqual(calls, ['222222', '333333']);
  assert.equal(pool.getHealthyCount(), 2, 'bot 2 disabled, bots 1 and 3 still healthy');

  // Next call starts at bot 1 (111111) which hits FLOOD_WAIT -> rotates to bot 3 (333333).
  calls.length = 0;
  const stream2 = await pool.downloadNodeStream({ channel: { id: '1' }, messageId: 1 });
  assert.equal((await collect(stream2)).toString(), 'from-333333');
  assert.deepEqual(calls, ['111111', '333333']);
  assert.equal(pool.getHealthyCount(), 1, 'bot 1 cooling down, bot 2 dead, only bot 3 healthy');
  await pool.close();
});

test('createBotPoolDriver waits out a FLOOD_WAIT during bot start instead of aborting the pool', async () => {
  const tok1 = '111111:AAAAAAAAAAAAAAAAAAAAAA';
  const tok2 = '222222:BBBBBBBBBBBBBBBBBBBBBB';
  const attempts = {};
  const sleeps = [];
  const warnings = [];
  const pool = await createBotPoolDriver({
    apiId: 1,
    apiHash: 'hash',
    botTokens: [tok1, tok2],
    startAttempts: 2,
    sleep: async ms => { sleeps.push(ms); },
    logger: { warn: msg => warnings.push(msg) },
    driverFactory: async ({ botToken }) => {
      const id = botToken.split(':')[0];
      attempts[id] = (attempts[id] || 0) + 1;
      if (id === '111111' && attempts[id] === 1) {
        const err = new Error('Telegram API error 420: FLOOD_WAIT_85');
        err.text = 'FLOOD_WAIT_85';
        throw err;
      }
      if (id === '222222') throw new Error('401 TOKEN_INVALID');
      return {
        self: async () => ({ id, displayName: `bot-${id}` }),
        close: async () => {},
      };
    },
  });
  assert.deepEqual(sleeps, [87000], 'waited FLOOD_WAIT_85 + 2s buffer before retrying bot #1');
  assert.equal(attempts['111111'], 2, 'flooded bot retried');
  assert.equal(attempts['222222'], 1, 'non-flood start failure is not retried');
  assert.equal(pool.poolSize, 1, 'started bot kept even though a sibling token failed');
  assert.ok(warnings.some(w => w.includes('FLOOD_WAIT_85')));
  const me = await pool.self();
  assert.equal(me.id, '111111');
  await pool.close();
});

test('createBotPoolDriver rotates through a sparse pool after a skipped start', async () => {
  const tok1 = '111111:AAAAAAAAAAAAAAAAAAAAAA';
  const tok2 = '222222:BBBBBBBBBBBBBBBBBBBBBB';
  const tok3 = '333333:CCCCCCCCCCCCCCCCCCCCCC';
  const starts = [];
  const pool = await createBotPoolDriver({
    apiId: 1,
    apiHash: 'hash',
    botTokens: [tok1, tok2, tok3],
    startAttempts: 3,
    sleep: async () => { throw new Error('unexpected sleep'); },
    logger: { warn: () => {} },
    driverFactory: async ({ botToken }) => {
      const id = botToken.split(':')[0];
      if (id === '111111') throw new Error('401 TOKEN_INVALID');
      starts.push(id);
      return {
        self: async () => ({ id }),
        close: async () => {},
      };
    },
  });
  assert.equal(pool.poolSize, 2);
  assert.deepEqual(starts, ['222222', '333333']);
  // Token indexes are 1 and 2 (token 0 never started). Rotation must visit
  // each live entry once, not repeat the first entry because its array
  // position differs from its original token index.
  const seen = [];
  seen.push((await pool.self()).id);
  seen.push((await pool.self()).id);
  assert.deepEqual(seen, ['222222', '333333']);
  await pool.close();
});

test('getArchivePoolSnapshot reports bot-pool, user-session, and unconfigured states', () => {
  clearFloodWait();
  const tok1 = '111111:AAAAAAAAAAAAAAAAAAAAAA';
  const tok2 = '222222:BBBBBBBBBBBBBBBBBBBBBB';
  const poolSnap = getArchivePoolSnapshot({
    TG_API_ID: '1',
    TG_API_HASH: 'h',
    TG_BOT_TOKENS: `${tok1},${tok2}`,
    ARCHIVE_SERVE: '1',
    ARCHIVE_RECLAIM_HF: 'apply',
  });
  assert.equal(poolSnap.enabled, true);
  assert.equal(poolSnap.mode, 'bot-pool');
  assert.equal(poolSnap.configuredBots, 2);
  assert.equal(poolSnap.serveEnabled, true);
  assert.equal(poolSnap.reclaimMode, 'apply');

  const userSnap = getArchivePoolSnapshot({
    TG_API_ID: '1',
    TG_API_HASH: 'h',
    TG_SESSION: 'sess',
    ARCHIVE_SERVE: '0',
  });
  assert.equal(userSnap.enabled, true);
  assert.equal(userSnap.mode, 'user-session');
  assert.equal(userSnap.serveEnabled, false);

  const offSnap = getArchivePoolSnapshot({});
  assert.equal(offSnap.enabled, false);
  assert.equal(offSnap.mode, 'unconfigured');
});
