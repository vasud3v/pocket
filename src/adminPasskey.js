'use strict';

// WebAuthn / Passkey (Fingerprint, Face ID, Windows Hello) helper for the
// MewPocket admin console. Uses @simplewebauthn/server for cryptographic
// verification and keeps zero biometric data — only public keys & counters.

const crypto = require('crypto');
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require('@simplewebauthn/server');
const { parseCookies } = require('./util');
const adminSecurity = require('./adminSecurity');

const CHALLENGE_COOKIE = 'catadmin_chal';
const CHALLENGE_TTL_MS = 60 * 1000;
const MAX_CHALLENGES = 50;
const RP_NAME = 'MewPocket Admin';

// In-memory single-use challenge store (id -> { challenge, rpID, origin, purpose, exp }).
const challenges = new Map();

function pruneChallenges(now = Date.now()) {
  for (const [id, entry] of challenges.entries()) {
    if (!entry || entry.exp <= now) challenges.delete(id);
  }
  while (challenges.size >= MAX_CHALLENGES) {
    const oldest = challenges.keys().next().value;
    if (oldest === undefined) break;
    challenges.delete(oldest);
  }
}

function resolveRp(req) {
  const hostHeader = String((req && req.get && (req.get('x-forwarded-host') || req.get('host'))) || 'localhost')
    .split(',')[0].trim();
  const hostname = hostHeader.replace(/:\d+$/, '').toLowerCase() || 'localhost';
  const configuredRp = String(process.env.ADMIN_RP_ID || '').trim().toLowerCase();
  const rpID = configuredRp || hostname;

  const originHeader = req && req.get ? req.get('origin') : '';
  let expectedOrigin = '';
  if (originHeader && adminSecurity.originAllowed(originHeader)) {
    expectedOrigin = new URL(originHeader).origin;
  } else {
    const proto = (req && (req.secure || String((req.headers && req.headers['x-forwarded-proto']) || '').split(',')[0].trim() === 'https'))
      ? 'https'
      : 'http';
    expectedOrigin = `${proto}://${hostHeader}`;
  }
  return { rpID, rpName: RP_NAME, expectedOrigin };
}

function isSecureReq(req) {
  if (!req) return false;
  if (req.secure) return true;
  return String((req.headers && req.headers['x-forwarded-proto']) || '').split(',')[0].trim().toLowerCase() === 'https';
}

function saveChallenge(req, res, { challenge, rpID, expectedOrigin, purpose }) {
  pruneChallenges();
  const id = crypto.randomBytes(18).toString('base64url');
  challenges.set(id, {
    challenge,
    rpID,
    expectedOrigin,
    purpose,
    exp: Date.now() + CHALLENGE_TTL_MS,
  });
  if (res) {
    const secure = (process.env.NODE_ENV === 'production' || isSecureReq(req)) ? '; Secure' : '';
    res.append('Set-Cookie', `${CHALLENGE_COOKIE}=${encodeURIComponent(id)}; Path=/api/admin; HttpOnly; SameSite=Strict${secure}; Max-Age=${Math.floor(CHALLENGE_TTL_MS / 1000)}`);
  }
  return id;
}

function consumeChallenge(req, res, expectedPurpose) {
  const cookies = req ? parseCookies(req) : {};
  const id = String(cookies[CHALLENGE_COOKIE] || '');
  if (res) {
    const secure = (process.env.NODE_ENV === 'production' || isSecureReq(req)) ? '; Secure' : '';
    res.append('Set-Cookie', `${CHALLENGE_COOKIE}=; Path=/api/admin; HttpOnly; SameSite=Strict${secure}; Max-Age=0`);
  }
  if (!id) return null;
  const entry = challenges.get(id);
  challenges.delete(id); // strictly single-use
  if (!entry || entry.exp <= Date.now()) return null;
  if (expectedPurpose && entry.purpose !== expectedPurpose) return null;
  return entry;
}

function b64uToUint8(value) {
  return new Uint8Array(Buffer.from(String(value || ''), 'base64url'));
}

function uint8ToB64u(value) {
  return Buffer.from(value).toString('base64url');
}

function cleanLabel(raw) {
  const s = String(raw || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return (s || 'My Device').slice(0, 60);
}

function sanitizePasskeyRow(row) {
  return {
    id: row.id,
    label: row.label || 'Device',
    deviceType: row.device_type || null,
    backedUp: Boolean(row.backed_up),
    transports: Array.isArray(row.transports) ? row.transports : [],
    createdBy: row.created_by || null,
    createdAt: Number(row.created_at) || null,
    lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null,
  };
}

async function buildRegistrationOptions(req, res, existingPasskeys = [], { crossPlatform = false } = {}) {
  const { rpID, rpName, expectedOrigin } = resolveRp(req);
  const excludeCredentials = (existingPasskeys || []).map(p => ({
    id: p.id,
    transports: Array.isArray(p.transports) && p.transports.length ? p.transports : undefined,
  }));
  const authenticatorSelection = {
    residentKey: 'preferred',
    userVerification: 'required',
  };
  if (!crossPlatform) authenticatorSelection.authenticatorAttachment = 'platform';

  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: (req && req.user && req.user.username) ? `admin (${req.user.username})` : 'MewPocket Operator',
    userID: new Uint8Array(Buffer.from('mewpocket-admin', 'utf8')),
    attestationType: 'none',
    excludeCredentials,
    authenticatorSelection,
  });

  saveChallenge(req, res, {
    challenge: options.challenge,
    rpID,
    expectedOrigin,
    purpose: 'register',
  });
  return options;
}

async function verifyRegistration(req, res, responseBody, label) {
  const entry = consumeChallenge(req, res, 'register');
  if (!entry) {
    const err = new Error('Passkey registration challenge expired. Please try again.');
    err.status = 400;
    throw err;
  }
  const verification = await verifyRegistrationResponse({
    response: responseBody,
    expectedChallenge: entry.challenge,
    expectedOrigin: entry.expectedOrigin,
    expectedRPID: entry.rpID,
    requireUserVerification: true,
  });
  if (!verification.verified || !verification.registrationInfo) {
    const err = new Error('Passkey verification failed.');
    err.status = 400;
    throw err;
  }
  const info = verification.registrationInfo;
  const cred = info.credential;
  return {
    id: String(cred.id),
    label: cleanLabel(label),
    public_key: uint8ToB64u(cred.publicKey),
    counter: Number(cred.counter) || 0,
    device_type: info.credentialDeviceType || null,
    backed_up: Boolean(info.credentialBackedUp),
    transports: Array.isArray(cred.transports) ? cred.transports : [],
    created_by: (req && req.user && req.user.username) ? req.user.username : 'token',
    created_at: Date.now(),
    last_used_at: null,
  };
}

async function buildAuthenticationOptions(req, res, passkeys = []) {
  const { rpID, expectedOrigin } = resolveRp(req);
  const allowCredentials = (passkeys || []).map(p => ({
    id: p.id,
    transports: Array.isArray(p.transports) && p.transports.length ? p.transports : undefined,
  }));
  const options = await generateAuthenticationOptions({
    rpID,
    allowCredentials,
    userVerification: 'required',
  });
  saveChallenge(req, res, {
    challenge: options.challenge,
    rpID,
    expectedOrigin,
    purpose: 'login',
  });
  return options;
}

async function verifyAuthentication(req, res, responseBody, passkeyRow) {
  const entry = consumeChallenge(req, res, 'login');
  if (!entry) {
    const err = new Error('Passkey challenge expired. Please try again.');
    err.status = 400;
    throw err;
  }
  if (!passkeyRow || !passkeyRow.public_key) {
    const err = new Error('Unknown passkey.');
    err.status = 401;
    throw err;
  }
  const verification = await verifyAuthenticationResponse({
    response: responseBody,
    expectedChallenge: entry.challenge,
    expectedOrigin: entry.expectedOrigin,
    expectedRPID: entry.rpID,
    requireUserVerification: true,
    credential: {
      id: passkeyRow.id,
      publicKey: b64uToUint8(passkeyRow.public_key),
      counter: Number(passkeyRow.counter) || 0,
      transports: Array.isArray(passkeyRow.transports) ? passkeyRow.transports : undefined,
    },
  });
  if (!verification.verified || !verification.authenticationInfo) {
    const err = new Error('Passkey signature verification failed.');
    err.status = 401;
    throw err;
  }
  return {
    verified: true,
    newCounter: Number(verification.authenticationInfo.newCounter) || 0,
    lastUsedAt: Date.now(),
  };
}

function clearChallengesForTest() {
  challenges.clear();
}

module.exports = {
  CHALLENGE_COOKIE,
  resolveRp,
  cleanLabel,
  sanitizePasskeyRow,
  buildRegistrationOptions,
  verifyRegistration,
  buildAuthenticationOptions,
  verifyAuthentication,
  _internals: { saveChallenge, consumeChallenge, b64uToUint8, uint8ToB64u, clearChallengesForTest },
};
