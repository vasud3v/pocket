'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dup = require('../src/duplicateDetect');

test('duplicateDetect: computes stable 64-bit dHash and Hamming distance', () => {
  const bufA = Buffer.alloc(72);
  const bufB = Buffer.alloc(72);
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 9; x += 1) {
      bufA[y * 9 + x] = x * 25;
      bufB[y * 9 + x] = Math.min(255, x * 25 + 3); // slight brightness shift
    }
  }
  const hA = dup.computeDHashFromGray9x8(bufA);
  const hB = dup.computeDHashFromGray9x8(bufB);
  assert.equal(hA.length, 16);
  assert.equal(dup.hammingDistanceHex(hA, hB), 0);
  assert.equal(dup.hammingDistanceHex('0000000000000000', '000000000000000f'), 4);
});

test('duplicateDetect: flags matching signatures and ignores distinct clips', () => {
  const target = ['0011223344556677', '8899aabbccddeeff', '1234567890abcdef', 'fedcba0987654321'];
  const nearCopy = ['0011223344556676', '8899aabbccddeeff', '1234567890abcdee', 'fedcba0987654321'];
  const other = ['ffffffffffffffff', '0000000000000000', 'ffffffffffffffff', '0000000000000000'];

  const hits = dup.findDuplicates([
    { name: 'copy.mp4', signature: nearCopy },
    { name: 'other.mp4', signature: other },
  ], target);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].name, 'copy.mp4');
  assert.equal(hits[0].duplicate, true);
  assert.equal(hits[0].matchRatio, 1);
});
