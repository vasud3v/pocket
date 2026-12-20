'use strict';

// The flood policy decides whether an account survives a multi-terabyte
// backfill. Every branch is pinned here, with a fake clock.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyError, backoffDelayMs, withFloodRetry, BASE_DELAY_MS, MAX_DELAY_MS,
} = require('../src/archive/flood');

const floodError = (seconds, premium = false) => Object.assign(
  new Error(`FLOOD${premium ? '_PREMIUM' : ''}_WAIT_${seconds}`),
  { code: 420, text: `FLOOD${premium ? '_PREMIUM' : ''}_WAIT_${seconds}`, seconds }
);

test('a flood wait is read as a flood wait, with its seconds', () => {
  const verdict = classifyError(floodError(42));
  assert.equal(verdict.kind, 'flood');
  assert.equal(verdict.seconds, 42);
});

test('FLOOD_PREMIUM_WAIT is handled the same way as FLOOD_WAIT', () => {
  const verdict = classifyError(floodError(7, true));
  assert.equal(verdict.kind, 'flood');
  assert.equal(verdict.seconds, 7);
});

test('a 420 carrying only .seconds is still recognised', () => {
  const error = Object.assign(new Error('Too many requests'), { code: 420, seconds: 15 });
  assert.deepEqual(classifyError(error), { kind: 'flood', seconds: 15, permanent: false });
});

test('a broken session is fatal for the process, not retried per item', () => {
  for (const text of ['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'AUTH_KEY_DUPLICATED']) {
    const verdict = classifyError(Object.assign(new Error(text), { code: 401, text }));
    assert.equal(verdict.kind, 'session', text);
  }
});

test('"this request is wrong" errors are never retried', () => {
  for (const text of ['FILE_TOO_BIG', 'CHANNEL_INVALID', 'MEDIA_INVALID', 'FILE_PARTS_INVALID']) {
    const verdict = classifyError(Object.assign(new Error(text), { code: 400, text }));
    assert.equal(verdict.kind, 'fatal', text);
    assert.equal(verdict.permanent, true, text);
  }
});

test('transport failures are retryable', () => {
  assert.equal(classifyError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })).kind, 'transport');
  assert.equal(classifyError(new Error('socket hang up')).kind, 'transport');
});

test('an unknown error is fatal by default: guessing is how accounts get limited', () => {
  assert.equal(classifyError(new Error('something odd')).kind, 'fatal');
  assert.equal(classifyError(null).kind, 'fatal');
});

test('backoff grows exponentially and stays under the ceiling', () => {
  const fixed = () => 1; // deterministic jitter
  const delays = [1, 2, 3, 4, 5, 6, 7, 8].map(attempt => backoffDelayMs({ attempt, random: fixed }));
  for (let i = 1; i < delays.length; i += 1) {
    assert.ok(delays[i] >= delays[i - 1], `delay ${i} must not shrink`);
  }
  assert.equal(delays[0], BASE_DELAY_MS);
  assert.ok(delays.every(d => d <= MAX_DELAY_MS));
  // Full jitter: the same attempt can produce a different delay.
  assert.notEqual(backoffDelayMs({ attempt: 4, random: () => 0.1 }), backoffDelayMs({ attempt: 4, random: () => 0.9 }));
});

test('a flood wait sleeps exactly what the server asked, then succeeds', async () => {
  const slept = [];
  let calls = 0;
  const result = await withFloodRetry(async () => {
    calls += 1;
    if (calls === 1) throw floodError(30);
    return 'ok';
  }, { sleep: async ms => slept.push(ms), random: () => 1, logger: {} });
  assert.equal(result, 'ok');
  assert.equal(calls, 2);
  assert.equal(slept.length, 1);
  // 30 s plus a small guard, never less than the server demanded.
  assert.ok(slept[0] >= 30_000 && slept[0] < 31_000, `slept ${slept[0]}`);
});

test('an account-wide park is honoured by a sibling call that has not yet failed', async () => {
  const slept = [];
  const state = {};
  let clock = 1000;
  const now = () => clock;
  const sleep = async ms => { slept.push(ms); clock += ms; };
  // First call learns about a 20 s flood and parks the account.
  await withFloodRetry(async () => { throw floodError(20); }, { state, sleep, now, attempts: 2, logger: {}, random: () => 1 })
    .catch(() => {});
  const parked = state.floodUntil;
  assert.equal(parked, 0, 'the park is cleared once the flood call has slept it out');

  // Now simulate a sibling arriving while parked: it waits without a 420 of its own.
  state.floodUntil = clock + 5_000;
  let attempts = 0;
  await withFloodRetry(async () => { attempts += 1; return 'done'; }, { state, sleep, now, logger: {}, random: () => 1 });
  assert.equal(attempts, 1);
  assert.deepEqual(slept.slice(-1), [5_000]);
});

test('a fatal error fails on the first attempt', async () => {
  let calls = 0;
  await assert.rejects(
    withFloodRetry(async () => { calls += 1; throw Object.assign(new Error('FILE_TOO_BIG'), { code: 400, text: 'FILE_TOO_BIG' }); },
      { sleep: async () => {}, logger: {} }),
    /FILE_TOO_BIG/
  );
  assert.equal(calls, 1);
});

test('a broken session escapes the retry loop immediately', async () => {
  let calls = 0;
  await assert.rejects(
    withFloodRetry(async () => { calls += 1; throw Object.assign(new Error('SESSION_REVOKED'), { code: 401, text: 'SESSION_REVOKED' }); },
      { sleep: async () => {}, logger: {} }),
    /SESSION_REVOKED/
  );
  assert.equal(calls, 1);
});

test('retries stop at the attempt budget and rethrow the last error', async () => {
  let calls = 0;
  await assert.rejects(
    withFloodRetry(async () => { calls += 1; throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); },
      { attempts: 3, sleep: async () => {}, random: () => 1, logger: {} }),
    /ECONNRESET/
  );
  assert.equal(calls, 3);
  const annotated = await withFloodRetry(async () => {
    throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  }, { attempts: 1, sleep: async () => {}, logger: {} }).catch(e => e);
  assert.equal(annotated.classified.kind, 'transport');
});
