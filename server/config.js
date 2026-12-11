'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.TELEHEALTH_DATA || path.join(__dirname, '..', 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

const DEFAULTS = {
  // The web server only listens on this machine; Caddy adds HTTPS in front of it.
  host: '127.0.0.1',
  port: 3000,
  // Built-in STUN server (UDP). Set to 0 to turn it off.
  stunPort: 3478,
  // Optional TURN relay, e.g. { "urls": ["turn:example.com:3478"], "secret": "..." }
  turn: null,
  // Built-in relay on the same UDP port, for networks where browsers cannot
  // connect directly. Set to false to run plain STUN only.
  builtInRelay: true,
  // This computer's address on your network, e.g. "192.168.1.50". Leave null
  // to detect it. Set it if the server window shows the wrong address.
  lanAddress: null,
  // true = always go through the relay, so participants never learn each
  // other's internet addresses. Uses this computer's bandwidth for every call.
  relayOnly: false,
  // Address shown as the client link. Leave null to use the domain in the
  // Caddyfile.
  publicUrl: null,
  // Page Telehealth.bat opens in the browser at start. Leave null for the
  // provider page on this computer (http://localhost:<port>/provider).
  startupUrl: null,
  // Video codec everyone in a session is asked to prefer: 'vp9', 'vp8',
  // 'h264', 'av1' or 'auto' (let the browsers decide). Changed from the
  // Settings button on the provider page.
  videoCodec: 'vp9',
  // Microphone clean-up applied on everyone's device. Also in Settings.
  noiseSuppression: true,
  echoCancellation: true,
  // One-tap messages the provider can send to people in the waiting room.
  // Edited from the Settings button on the provider page.
  waitingMessages: [
    "I'll be with you shortly.",
    "I'm running about 5 minutes late. Thank you for your patience.",
    'Please check that your camera and microphone are working.',
  ],
  // Addresses of other computers allowed to act as this server's HTTPS front
  // door (Caddy). Leave empty when Caddy runs on this computer.
  trustedProxies: [],
  providerName: 'Provider',
  // An open provider page signs itself out after this many minutes with no
  // mouse, keyboard or touch activity, nobody in session and nobody waiting.
  pageIdleMinutes: 60,
  // Once the provider page is closed, the sign-in is dropped after this long.
  idleMinutes: 15,
  // Sign-in never lasts longer than this, whatever happens.
  maxSessionHours: 12,
};

function load() {
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return { ...DEFAULTS, ...stored };
}

function save(config) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
}

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32, SCRYPT);
  return { salt: salt.toString('base64'), hash: hash.toString('base64') };
}

function verifyPassword(password, stored) {
  if (!stored || !stored.salt || !stored.hash) return false;
  const expected = Buffer.from(stored.hash, 'base64');
  const actual = crypto.scryptSync(String(password), Buffer.from(stored.salt, 'base64'), expected.length, SCRYPT);
  return crypto.timingSafeEqual(expected, actual);
}

module.exports = { DATA_DIR, CONFIG_FILE, DEFAULTS, load, save, hashPassword, verifyPassword };
