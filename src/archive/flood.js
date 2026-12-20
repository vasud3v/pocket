'use strict';

// Flood-wait and retry policy for the Telegram archive.
//
// Telegram does not publish user-account rate limits; it answers with 420
// FLOOD_WAIT_<n> / FLOOD_PREMIUM_WAIT_<n> and expects the client to sleep. The
// two failure modes that matter are therefore:
//   * a flood wait, where the server told us exactly how long to wait, and
//   * a transport failure, where we have to guess a growing delay.
// Everything else (bad request, session revoked, file too big) must fail loudly
// and immediately: retrying those is how an account gets restricted.
//
// Pure functions with an injected sleep, so the policy is tested in milliseconds
// instead of real minutes.

const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 15 * 60 * 1000;
// A server-announced wait longer than this is not worth blocking a session for;
// the caller parks the item and picks it up next run.
const MAX_HONOURED_FLOOD_MS = 60 * 60 * 1000;

// Error shapes we accept: an mtcute tl.RpcError (code/text/seconds), a plain
// Error with those fields copied on, or a message that merely mentions the type.
function classifyError(error) {
  const message = String((error && (error.text || error.message)) || '');
  const code = Number(error && error.code);

  const floodMatch = /FLOOD(?:_PREMIUM)?_WAIT_(\d+)/.exec(message);
  if (floodMatch) {
    return { kind: 'flood', seconds: Number(floodMatch[1]), permanent: false };
  }
  // mtcute fills .seconds for parameterised errors; trust it when the type text
  // was stripped somewhere along the way.
  if (code === 420 && Number(error && error.seconds) > 0) {
    return { kind: 'flood', seconds: Number(error.seconds), permanent: false };
  }
  if (/FLOOD/.test(message) && code === 420) {
    return { kind: 'flood', seconds: Math.max(1, Number(error && error.seconds) || 30), permanent: false };
  }

  // Fatal: the request itself is wrong. Repeating it cannot help.
  if (/FILE_PARTS_INVALID|FILE_TOO_BIG|CHANNEL_INVALID|CHAT_ID_INVALID|PEER_ID_INVALID/.test(message)) {
    return { kind: 'fatal', reason: message, permanent: true };
  }
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/.test(message)) {
    // The session is gone: every later call fails too, so the worker must stop
    // rather than burn the queue. Not "permanent" per item, fatal per process.
    return { kind: 'session', reason: message, permanent: true };
  }
  if (/MEDIA_EMPTY|MEDIA_INVALID|DOCUMENT_INVALID|PHOTO_EXT_INVALID/.test(message)) {
    return { kind: 'fatal', reason: message, permanent: true };
  }

  // Transport: worth another attempt with a growing delay.
  if (error && ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET'].includes(error.code)) {
    return { kind: 'transport', reason: String(error.message || error.code), permanent: false };
  }
  if (/timeout|timed out|socket hang up|network|fetch failed/i.test(message)) {
    return { kind: 'transport', reason: message, permanent: false };
  }

  return { kind: 'fatal', reason: message || 'unknown error', permanent: true };
}

// Exponential with full jitter, plus a floor well above the observed flood
// cadence so a burst of retries never arrives in lockstep.
function backoffDelayMs({ attempt = 1, random = Math.random } = {}) {
  const exponential = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1));
  const jitter = 0.5 + random() * 0.5; // 50-100% of the interval
  return Math.round(exponential * jitter);
}

/**
 * Run `task` under the flood policy.
 *
 * - flood: sleep exactly what the server asked (plus a small guard), then retry
 * - transport: sleep an exponential backoff, then retry
 * - fatal/session: throw immediately, no retry
 *
 * `state.floodUntil` lets a caller share one account-wide park window across
 * concurrent uploads: if another part already learned about a 40 s wait, the
 * others sleep it out too instead of collecting their own 420s.
 */
async function withFloodRetry(task, options = {}) {
  const {
    attempts = 4,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    random = Math.random,
    now = () => Date.now(),
    state = {},
    label = 'tg',
    logger = console,
  } = options;

  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    // Honour an account-wide park learned by a sibling call.
    const parkUntil = Number(state.floodUntil) || 0;
    if (parkUntil > now()) {
      const wait = parkUntil - now();
      logger.warn?.(`[${label}] account parked, waiting ${Math.ceil(wait / 1000)}s before attempt ${attempt}`);
      await sleep(wait);
    }
    try {
      return await task(attempt);
    } catch (error) {
      const verdict = classifyError(error);
      lastError = error;
      if (verdict.kind === 'session') throw error;
      if (verdict.kind === 'fatal' || attempt >= attempts) {
        error.classified = verdict;
        throw error;
      }
      if (verdict.kind === 'flood') {
        const wait = Math.min(verdict.seconds * 1000 + 250, MAX_HONOURED_FLOOD_MS);
        state.floodUntil = now() + wait;
        logger.warn?.(`[${label}] FLOOD_WAIT_${verdict.seconds}, sleeping ${Math.round(wait / 1000)}s (attempt ${attempt}/${attempts})`);
        await sleep(wait);
        state.floodUntil = 0;
      } else {
        const wait = backoffDelayMs({ attempt, random });
        logger.warn?.(`[${label}] ${verdict.reason}, retrying in ${Math.round(wait / 1000)}s (attempt ${attempt}/${attempts})`);
        await sleep(wait);
      }
    }
  }
  throw lastError;
}

module.exports = {
  classifyError, backoffDelayMs, withFloodRetry,
  BASE_DELAY_MS, MAX_DELAY_MS, MAX_HONOURED_FLOOD_MS,
};
