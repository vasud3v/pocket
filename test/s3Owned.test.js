'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { HfAccount } = require('../src/storage/hf');
const { HfPool } = require('../src/storage/pool');

test('HfAccount supports custom owned S3 endpoints without namespace', () => {
  const owned = new HfAccount({
    id: 'owned-pub',
    bucket: 'mewpocket-public',
    endpoint: 'https://s3.example.com/',
    publicBase: 'https://cdn.example.com/',
    accessKey: 'AKIAEXAMPLE',
    secretKey: 'SECRETEXAMPLE',
    region: 'auto',
    visibility: 'public',
    quotaBytes: 100 * 1024 ** 3,
  });

  assert.equal(owned.configured, true);
  assert.equal(owned.provider, 's3');
  assert.equal(owned.priority, 10);
  assert.equal(owned.publicUrlStyle, 'path');
  assert.equal(owned.endpoint, 'https://s3.example.com');
  assert.equal(
    owned.publicUrl('f/ab/cd/file.mp4'),
    'https://cdn.example.com/mewpocket-public/f/ab/cd/file.mp4'
  );

  const direct = new HfAccount({
    id: 'owned-direct',
    bucket: 'mewpocket-public',
    endpoint: 'https://s3.example.com',
    publicBase: 'https://files.example.com',
    publicUrlStyle: 'direct',
    accessKey: 'AKIAEXAMPLE',
    secretKey: 'SECRETEXAMPLE',
  });
  assert.equal(
    direct.publicUrl('f/ab/cd/file.mp4'),
    'https://files.example.com/f/ab/cd/file.mp4'
  );
});

test('HfAccount keeps Hugging Face defaults and URL format unchanged', () => {
  const hf = new HfAccount({
    id: 'hf-pub',
    namespace: 'mewpocket',
    bucket: 'mewpocket',
    accessKey: 'HFAKEXAMPLE',
    secretKey: 'SECRETEXAMPLE',
  });

  assert.equal(hf.configured, true);
  assert.equal(hf.provider, 'hf');
  assert.equal(hf.priority, 0);
  assert.equal(hf.publicUrlStyle, 'hf');
  assert.equal(hf.endpoint, 'https://mewpocket.s3.hf.co');
  assert.equal(
    hf.publicUrl('f/ab/cd/file.mp4'),
    'https://huggingface.co/buckets/mewpocket/mewpocket/resolve/f/ab/cd/file.mp4'
  );
});

test('HfPool prefers higher-priority owned S3 over HF and falls back when full', () => {
  const pool = new HfPool([
    {
      id: 'hf-pub',
      namespace: 'mewpocket',
      bucket: 'mewpocket',
      accessKey: 'HFAKEXAMPLE',
      secretKey: 'SECRETEXAMPLE',
      visibility: 'public',
      quotaBytes: 500,
    },
    {
      id: 'owned-pub',
      bucket: 'mewpocket-public',
      endpoint: 'https://s3.example.com',
      accessKey: 'AKIAEXAMPLE',
      secretKey: 'SECRETEXAMPLE',
      visibility: 'public',
      quotaBytes: 100,
    },
  ]);

  // Even though HF has 500 bytes headroom vs owned's 100, owned wins due to priority 10 > 0.
  assert.equal(pool.pick(50, { visibility: 'public' }).id, 'owned-pub');
  // Too large for owned S3 -> automatically falls back to HF.
  assert.equal(pool.pick(200, { visibility: 'public' }).id, 'hf-pub');

  const snap = pool.snapshot();
  const ownedSnap = snap.accounts.find(a => a.id === 'owned-pub');
  assert.equal(ownedSnap.provider, 's3');
  assert.equal(ownedSnap.priority, 10);
});
