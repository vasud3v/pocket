'use strict';

// Verification against the published AWS SigV4 test vectors. These do not need
// credentials or network access; if the signer drifts, these fail.

const test = require('node:test');
const assert = require('node:assert/strict');
const { presignUrl, signedRequest } = require('../src/storage/sigv4');

const ACCESS_KEY = 'AKIAIOSFODNN7EXAMPLE';
const SECRET_KEY = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const NOW = new Date('2013-05-24T00:00:00.000Z');

test('presigned GET matches the AWS documentation example', () => {
  const url = presignUrl({
    method: 'GET',
    endpoint: 'https://examplebucket.s3.amazonaws.com',
    path: '/test.txt',
    accessKey: ACCESS_KEY,
    secretKey: SECRET_KEY,
    expires: 86400,
    now: NOW,
  });
  assert.equal(
    url,
    'https://examplebucket.s3.amazonaws.com/test.txt'
      + '?X-Amz-Algorithm=AWS4-HMAC-SHA256'
      + '&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request'
      + '&X-Amz-Date=20130524T000000Z'
      + '&X-Amz-Expires=86400'
      + '&X-Amz-SignedHeaders=host'
      + '&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404'
  );
});

test('signed GET matches the AWS documentation example', () => {
  const request = signedRequest({
    method: 'GET',
    endpoint: 'https://examplebucket.s3.amazonaws.com',
    path: '/test.txt',
    headers: { range: 'bytes=0-9' },
    accessKey: ACCESS_KEY,
    secretKey: SECRET_KEY,
    now: NOW,
  });
  assert.equal(request.url, 'https://examplebucket.s3.amazonaws.com/test.txt');
  assert.equal(request.headers['x-amz-date'], '20130524T000000Z');
  assert.equal(
    request.headers.Authorization,
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, '
      + 'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, '
      + 'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41'
  );
});

test('presigned PUT for a multipart part keeps partNumber and uploadId in the query', () => {
  const url = presignUrl({
    method: 'PUT',
    endpoint: 'https://acct.s3.hf.co',
    path: '/bucket/f/ab/cd/key.bin',
    accessKey: ACCESS_KEY,
    secretKey: SECRET_KEY,
    query: { partNumber: '3', uploadId: 'abc+def/==' },
    now: NOW,
  });
  assert.match(url, /[?&]partNumber=3(&|$)/);
  assert.match(url, /uploadId=abc%2Bdef%2F%3D%3D/);
  assert.match(url, /X-Amz-Signature=[a-f0-9]{64}$/);
});

test('path segments are encoded but separators are preserved', () => {
  const url = presignUrl({
    method: 'PUT',
    endpoint: 'https://acct.s3.hf.co',
    path: '/bucket/a b/c+d.bin',
    accessKey: ACCESS_KEY,
    secretKey: SECRET_KEY,
    now: NOW,
  });
  assert.match(url, /^https:\/\/acct\.s3\.hf\.co\/bucket\/a%20b\/c%2Bd\.bin\?/);
});

test('expiry is clamped to the SigV4 maximum of seven days', () => {
  const url = presignUrl({
    method: 'GET',
    endpoint: 'https://acct.s3.hf.co',
    path: '/bucket/key',
    accessKey: ACCESS_KEY,
    secretKey: SECRET_KEY,
    expires: 9999999,
    now: NOW,
  });
  assert.match(url, /X-Amz-Expires=604800/);
});
