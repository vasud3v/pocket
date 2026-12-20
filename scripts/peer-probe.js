'use strict';

// One-off diagnostic: prove how a channel must be addressed from a fresh process.
// Writes nothing, deletes nothing.
const fs = require('fs');

(async () => {
  const local = JSON.parse(fs.readFileSync('.tg-login.json', 'utf8'));
  const session = fs.readFileSync('.tg-session', 'utf8').trim();
  const { createMtcuteDriver } = require('../src/archive/tg');
  const driver = await createMtcuteDriver({ apiId: local.apiId, apiHash: local.apiHash, session });
  try {
    const canary = JSON.parse(fs.readFileSync('.tg-canary-channel.json', 'utf8'));
    const channel = { id: String(canary.id), accessHash: '' };
    const peer = await driver.resolveChannel(channel);
    if (!peer) { console.log('RESOLVE: channel not found in dialogs'); return; }
    console.log('resolved:', peer._,
      '| channelId:', peer.channelId, typeof peer.channelId,
      '| accessHash ctor:', peer.accessHash && peer.accessHash.constructor && peer.accessHash.constructor.name,
      '| value:', String(peer.accessHash));

    // Read the latest message with the REAL peer object.
    const tg = driver.raw;
    if (!tg) { console.log('(no raw client handle exposed)'); return; }
    const [latest] = await tg.getHistory(peer, { limit: 1 });
    if (!latest) { console.log('channel is empty; nothing to probe'); return; }
    console.log('object-peer getHistory: ok (latest id', latest.id + ')');
    const [message] = await tg.getMessages(peer, [latest.id]);
    console.log('object-peer getMessages:', message ? `ok (id ${message.id})` : 'empty');

    // The exact path a fresh restore process takes: id from the part row, hash as
    // a string. Both encodings of the same hash are tried.
    const bare = String(peer.channelId);
    const hashText = String(peer.accessHash);
    const attempts = [
      ['cloned object (same types)', { _: peer._, channelId: peer.channelId, accessHash: peer.accessHash }],
      ['string hash', { _: 'inputPeerChannel', channelId: Number(bare), accessHash: hashText }],
      ['Long.fromString', { _: 'inputPeerChannel', channelId: Number(bare), accessHash: require('@mtcute/core').Long.fromString(hashText) }],
      ['Long.fromBits hi/lo', (() => { const L = require('@mtcute/core').Long; const b = BigInt(hashText); return { _: 'inputPeerChannel', channelId: Number(bare), accessHash: L.fromBits(Number(b & 0xffffffffn), Number((b >> 32n) & 0xffffffffn), false) }; })()],
    ];
    for (const [label, candidate] of attempts) {
      try {
        const [msg] = await tg.getMessages(candidate, [latest.id]);
        console.log(`${label}: ${msg && msg.id ? `ok (id ${msg.id})` : 'empty'}`);
      } catch (error) {
        console.log(`${label}: ${error.message.slice(0, 60)}`);
      }
    }
  } finally {
    await driver.close().catch(() => {});
  }
})().catch(e => { console.error('FAILED:', e.message); process.exitCode = 1; });
