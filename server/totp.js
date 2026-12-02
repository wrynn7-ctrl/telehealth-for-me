'use strict';
// Time-based one-time codes (RFC 6238): the six-digit codes shown by
// authenticator apps such as Google Authenticator, Microsoft Authenticator
// and Authy.
const crypto = require('crypto');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_SECONDS = 30;

function base32Encode(buffer) {
  let bits = '';
  for (const byte of buffer) bits += byte.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i < bits.length; i += 5) out += ALPHABET[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}

function base32Decode(text) {
  let bits = '';
  for (const char of String(text).toUpperCase().replace(/[^A-Z2-7]/g, '')) bits += ALPHABET.indexOf(char).toString(2).padStart(5, '0');
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function codeAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const number = (digest.readUInt32BE(offset) & 0x7fffffff) % 1000000;
  return String(number).padStart(6, '0');
}

function newSecret() {
  return base32Encode(crypto.randomBytes(20));
}

// Returns the time step the code belongs to, or null if it is wrong. Accepts
// the previous and next 30-second step to allow for slightly-off phone clocks.
function verify(secret, code, now = Date.now()) {
  const given = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(given)) return null;
  const current = Math.floor(now / 1000 / STEP_SECONDS);
  let match = null;
  for (const step of [current - 1, current, current + 1]) {
    if (crypto.timingSafeEqual(Buffer.from(codeAt(secret, step)), Buffer.from(given))) match = step;
  }
  return match;
}

function uri(secret, account) {
  const label = encodeURIComponent(`Telehealth:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=Telehealth&algorithm=SHA1&digits=6&period=30`;
}

module.exports = { newSecret, verify, uri, codeAt, base32Encode, STEP_SECONDS };
